import { readFileSync } from "node:fs";
import {
  MAX_PROPAGATED_KEYS,
  traceAttributeKeyProblem,
} from "./context/keys.js";
import { isLoopbackHost } from "./dashboard/access.js";
import {
  type SecretDigests,
  secretDigests,
} from "./dashboard/startup-token.js";
import { logErrorOnce } from "./diagnostics.js";
import type { ExpectedRule } from "./errors/exception.js";
import type { NestrixExportFailureCallback } from "./export-status.js";
import { isDisabledByEnv } from "./kill-switch.js";
import {
  DEFAULT_METHODS,
  DISABLED_METHODS,
  ENTRY_METHODS,
  type ResolvedMethods,
} from "./methods/resolved.js";
import type {
  ClassMatcher,
  NestrixEnhancerKind,
  NestrixIntegrationsOptions,
  NestrixModuleOptions,
  NestrixOtlpOptions,
  NestrixQueueOptions,
  NestrixStoreOptions,
  RedactHook,
  UrlMatcher,
} from "./options.js";
import { parseResourceAttributesEnv } from "./otel/resource-env.js";
import {
  compileOutgoingPathRedactors,
  type OutgoingPathRedactor,
} from "./privacy.js";
import {
  DEFAULT_MAX_SPANS_PER_TRACE,
  MIN_MAX_SPANS_PER_TRACE,
} from "./trace-limit.js";

/** An OTLP/HTTP destination: `url` is the full traces URL, `/v1/traces` already applied. */
export interface ResolvedOtlp {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly timeoutMillis: number;
  readonly compression: OtlpCompression;
}

export type OtlpCompression = NonNullable<NestrixOtlpOptions["compression"]>;

/** The `user` option's function type. */
export type NestrixUserFunction = NonNullable<NestrixModuleOptions["user"]>;

/** The `context` option's function type (D-102). */
export type NestrixContextFunction = NonNullable<
  NestrixModuleOptions["context"]
>;

/** Every option with its default applied. Deeply frozen. */
export interface ResolvedOptions {
  /** `false` only when `NestrixModule.forRootAsync`'s factory returned `enabled: false`. */
  readonly enabled: boolean;
  readonly serviceName: string | undefined;
  /** `service.version` after the D-63 chain (`resolveServiceVersion`); `undefined` when nothing sets it. */
  readonly serviceVersion: string | undefined;
  /** The `user` option (P3-03), checked to be a function; `undefined` when off. */
  readonly user: NestrixUserFunction | undefined;
  /** The `context` option (D-102), checked to be a function; `undefined` when off. */
  readonly context: NestrixContextFunction | undefined;
  /** `contextPropagation` (D-102): keys carried as baggage; empty by default. */
  readonly contextPropagation: {
    readonly keys: readonly string[];
    readonly outgoing: boolean;
  };
  readonly resourceAttributes: Readonly<
    Record<string, string | number | boolean>
  >;
  readonly sampleRate: number;
  /** D-100. Defaults applied: `keepErrors` true, `keepSlowerThanMs` false. */
  readonly sampling: {
    readonly keepErrors: boolean;
    readonly keepSlowerThanMs: number | false;
  };
  /** D-78. An integer of at least 100, or `false` (off). Default 10,000. */
  readonly maxSpansPerTrace: number | false;
  readonly export: {
    /** `false` when export is off: `otlp: false`, or no endpoint by option or environment. */
    readonly otlp: ResolvedOtlp | false;
    readonly queue: {
      readonly maxQueueSize: number;
      readonly maxExportBatchSize: number;
      readonly scheduledDelayMillis: number;
    };
    /** `export.profiler` (P10-01, D-76). `false` when the option is off. */
    readonly profiler: ResolvedRemoteProfiler | false;
    /** `export.onFailure` (D-110), checked to be a function; `undefined` when unset. */
    readonly onFailure: NestrixExportFailureCallback | undefined;
  };
  readonly ignore: {
    readonly paths: readonly UrlMatcher[];
    readonly outgoing: readonly UrlMatcher[];
  };
  readonly http: {
    readonly requestHeaders: readonly string[];
    readonly responseHeaders: readonly string[];
    readonly redactQueryKeys: readonly string[];
    /** D-97. `'raw'` (default) or `'template'`. */
    readonly recordPath: "raw" | "template";
    /** The user's additions; `buildRedactedPathParams` adds the defaults. */
    readonly redactPathParams: readonly string[];
    /** Compiled `http.redactOutgoingPath` entries, in order. */
    readonly redactOutgoingPath: readonly OutgoingPathRedactor[];
  };
  readonly redact: RedactHook | undefined;
  /** Raw `OTEL_RESOURCE_ATTRIBUTES`; parsed by the telemetry setup (SDK 3 does not read it). */
  readonly otelResourceAttributes: string | undefined;
  /** The dashboard's static mode (P2-05). Runtime conditions (HTTP adapter, `@nestrix-js/ui`) are P2-06's. */
  readonly ui: ResolvedUi;
  /** Store limits, defaults applied. Meaningful only while the dashboard is on. */
  readonly store: Readonly<Required<NestrixStoreOptions>>;
  /** Log export. `otlp.url` is the full logs URL, `/v1/logs` already applied. */
  readonly logs: {
    readonly export: boolean;
    readonly otlp: ResolvedOtlp | false;
  };
  /** Level 2 method spans (P3-02). Effective only with `NestrixInstrument`. */
  readonly methods: ResolvedMethods;
  /** `false` when `metrics: false`. */
  readonly metrics: ResolvedMetrics | false;
  /** Level 3 integrations (P3-01): `pg` on, `mysql2` and `ioredis` off by default (D-49). */
  readonly integrations: ResolvedIntegrations;
  /** `errors` (D-94): `expected` is `undefined` for the default rule. */
  readonly errors: { readonly expected: ExpectedRule };
}

/** `export.profiler: true`, resolved (P10-01, D-76). */
export interface ResolvedRemoteProfiler {
  /**
   * Where the instance checks in, or `undefined` when no base endpoint resolves (trace export
   * off, or only `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` set). The core logs that once.
   */
  readonly target: ResolvedRemoteProfilerTarget | undefined;
}

export interface ResolvedRemoteProfilerTarget {
  /** Base endpoint, no trailing slash: `/v1/nestrix/check-in` is appended. */
  readonly baseUrl: string;
  /** The traces export headers (they carry the ingest key). */
  readonly headers: Readonly<Record<string, string>>;
  /** Per check-in request: `export.otlp.timeoutMillis`, default 10000. */
  readonly timeoutMillis: number;
}

/**
 * `export.profiler` (P10-01, D-76). A boolean or absent; anything else throws. On only when trace
 * export resolves; the base is `export.otlp.endpoint`, else `OTEL_EXPORTER_OTLP_ENDPOINT` (a full
 * traces URL set alone gives no base, as for metrics). With a base from `export.otlp.endpoint` the
 * headers are the traces export's. With a base from `OTEL_EXPORTER_OTLP_ENDPOINT` they are the
 * generic `OTEL_EXPORTER_OTLP_HEADERS` plus `export.otlp.headers`, never
 * `OTEL_EXPORTER_OTLP_TRACES_HEADERS`: that variable belongs to a traces URL that may be the
 * Nestrix server while the generic endpoint is a Collector, and the ingest key must not reach it.
 */
export function resolveRemoteProfiler(
  options: NestrixModuleOptions,
  env: Environment,
): ResolvedRemoteProfiler | false {
  const on: unknown = options.export?.profiler;
  checkBoolean("export.profiler", on);
  if (on !== true) return false;
  const traces = resolveOtlp(options, env);
  if (traces === false) return Object.freeze({ target: undefined });
  const otlp = options.export?.otlp || undefined;
  const optionBase = blank(otlp?.endpoint);
  const base = optionBase ?? blank(env.OTEL_EXPORTER_OTLP_ENDPOINT);
  if (base === undefined) return Object.freeze({ target: undefined });
  return Object.freeze({
    target: Object.freeze({
      baseUrl: base.replace(/\/+$/, ""),
      headers:
        optionBase !== undefined
          ? traces.headers
          : Object.freeze({
              ...parseHeaderList(env.OTEL_EXPORTER_OTLP_HEADERS),
              ...otlp?.headers,
            }),
      timeoutMillis: traces.timeoutMillis,
    }),
  });
}

/** Resolved `metrics` option (P6-02, D-66). */
export interface ResolvedMetrics {
  readonly runtime: boolean;
  /**
   * Where Nestrix's own `MeterProvider` would export, or `false` when trace export is off or no
   * metrics URL resolves. Used only when Nestrix owns the tracer provider.
   */
  readonly export: ResolvedMetricExport | false;
}

export interface ResolvedMetricExport {
  /** Full metrics URL, `/v1/metrics` already applied. */
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly timeoutMillis: number;
  readonly compression: OtlpCompression;
  /** `OTEL_METRIC_EXPORT_INTERVAL`, default 60000. */
  readonly intervalMillis: number;
}

/** `integrations`, defaults applied. Each is `false` or its options. */
export interface ResolvedIntegrations {
  readonly pg:
    | false
    | {
        readonly poolWaitThresholdMillis: number | false;
        readonly rootSpans: boolean;
        readonly transactions: boolean;
      };
  readonly mysql2: false | { readonly rootSpans: boolean };
  readonly ioredis: false | { readonly rootSpans: boolean };
}

/**
 * Resolved dashboard authentication. A configured token is kept only as digests: the plain token
 * is not in `ResolvedOptions`, so dumping the options (they are injectable) does not reveal it.
 */
export type ResolvedUiAuth =
  | ({ readonly kind: "token" } & SecretDigests)
  | {
      readonly kind: "custom";
      /** The user's function, called with `thisArg` as `this`. */
      readonly authorize: (request: unknown) => unknown;
      readonly thisArg: unknown;
    };

/** Why the dashboard is off before any request arrives. */
export type UiOffReason =
  /** `ui: false` or `ui.enabled: false`. */
  | "disabled"
  /** `'auto'` and `NODE_ENV` set to anything but `development`. */
  | "node-env"
  /** `ui.enabled: true` without `ui.auth`. */
  | "missing-auth"
  /** A `ui` value of the wrong shape: path, auth, token length, `enabled`, `startupToken`, `profiler`, `logs`. */
  | "invalid";

export interface ResolvedUiOff {
  readonly mode: "off";
  readonly reason: UiOffReason;
  /** `error` for `missing-auth` and `invalid`, `info` otherwise. P2-06 logs `message` at this level. */
  readonly severity: "info" | "error";
  /** The log line. Never contains a token. */
  readonly message: string;
}

export interface ResolvedUiAuto {
  readonly mode: "auto";
  /** Validated: starts with `/`, no trailing slash, only `A-Z a-z 0-9 . _ ~ / -`, no empty or dot segment. */
  readonly path: string;
  /** Whether requests also need the startup-token cookie (default `true`; `false` is the D-46 opt-out). */
  readonly startupToken: boolean;
  /** Checked in addition to the local-only rules, when given. */
  readonly auth: ResolvedUiAuth | undefined;
  /**
   * Whether the CPU profiler is offered (P7-02): `ui.profiler` is not `false` and the dashboard is
   * authenticated, by the startup token or by `auth`.
   */
  readonly profiler: boolean;
  /** Whether the store keeps `NestrixLogger` lines next to their trace: `ui.logs` is not `false`. */
  readonly logs: boolean;
}

export interface ResolvedUiEnabled {
  readonly mode: "enabled";
  readonly path: string;
  /** Always present: `enabled: true` without `auth` resolves to off. */
  readonly auth: ResolvedUiAuth;
  /** Whether the CPU profiler is offered (P7-02): `ui.profiler` is not `false`. */
  readonly profiler: boolean;
  /** Whether the store keeps `NestrixLogger` lines next to their trace: `ui.logs` is not `false`. */
  readonly logs: boolean;
}

/** The dashboard mode as far as options and `NODE_ENV` decide it (backlog P2, "Mode resolution"). */
export type ResolvedUi = ResolvedUiOff | ResolvedUiAuto | ResolvedUiEnabled;

export type Environment = Readonly<Record<string, string | undefined>>;

export const DEFAULT_QUEUE: Required<NestrixQueueOptions> = {
  maxQueueSize: 2048,
  maxExportBatchSize: 512,
  scheduledDelayMillis: 5000,
};
/**
 * Store limits, set from measurement (P2-12): see `store/limits.ts` for the reasoning and keep
 * the two in step (`test/dashboard-options.test.ts` checks it).
 */
export const DEFAULT_STORE: Readonly<Required<NestrixStoreOptions>> =
  Object.freeze({
    maxTraces: 5000,
    maxBytes: 32 * 1024 * 1024,
  });
export const DEFAULT_UI_PATH = "/_nestrix";
/** Shortest `ui.auth.token` accepted (architecture §4.7, backlog P2-05). */
export const MIN_UI_TOKEN_LENGTH = 32;
const DEFAULT_TIMEOUT_MILLIS = 10_000;
const TRACES_PATH = "/v1/traces";
const LOGS_PATH = "/v1/logs";

export { isDisabledByEnv };

function invalid(message: string): never {
  throw new Error(`Invalid Nestrix options: ${message}`);
}

function blank(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function checkPositiveInteger(name: string, value: number): void {
  if (!Number.isInteger(value) || value <= 0) {
    invalid(`${name} must be a positive integer, got ${String(value)}`);
  }
}

/** `key=value,key2=value2`, values percent-decoded, as `OTEL_EXPORTER_OTLP_HEADERS`. Bad pairs are skipped. */
function parseHeaderList(value: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!value) return out;
  for (const pair of value.split(",")) {
    const eq = pair.indexOf("=");
    if (eq <= 0) continue;
    const key = pair.slice(0, eq).trim();
    if (!key) continue;
    const raw = pair.slice(eq + 1).trim();
    try {
      out[key] = decodeURIComponent(raw);
    } catch {
      out[key] = raw;
    }
  }
  return out;
}

function withSignalPath(base: string, path: string): string {
  return `${base.replace(/\/+$/, "")}${path}`;
}

/**
 * How one signal's exports are sent: the option, then the signal's variable, then the generic one,
 * then gzip, except to this machine, where it would cost CPU and save no traffic (D-134). A variable
 * that is neither `gzip` nor `none` counts as unset; the exporter itself warns about it.
 */
function resolveCompression(
  option: unknown,
  signalEnv: string | undefined,
  genericEnv: string | undefined,
  url: string,
): OtlpCompression {
  if (option !== undefined && option !== "gzip" && option !== "none") {
    invalid('export.otlp.compression must be "gzip" or "none"');
  }
  for (const value of [option, signalEnv?.trim(), genericEnv?.trim()]) {
    if (value === "gzip" || value === "none") return value;
  }
  return isLoopbackHost(URL.parse(url)?.hostname) ? "none" : "gzip";
}

/** The OTLP destination of one signal: the option, then the signal's variable (as given), then the generic one. */
function resolveOtlp(
  options: NestrixModuleOptions,
  env: Environment,
  signal: "traces" | "logs" = "traces",
): ResolvedOtlp | false {
  const otlp = options.export?.otlp;
  if (otlp === false) return false;

  const path = signal === "logs" ? LOGS_PATH : TRACES_PATH;
  const optionEndpoint = blank(otlp?.endpoint);
  const signalEnv = blank(
    signal === "logs"
      ? env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT
      : env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT,
  );
  const genericEnv = blank(env.OTEL_EXPORTER_OTLP_ENDPOINT);
  let url: string;
  if (optionEndpoint) url = withSignalPath(optionEndpoint, path);
  else if (signalEnv) url = signalEnv;
  else if (genericEnv) url = withSignalPath(genericEnv, path);
  else return false;

  const timeoutMillis = otlp?.timeoutMillis ?? DEFAULT_TIMEOUT_MILLIS;
  checkPositiveInteger("export.otlp.timeoutMillis", timeoutMillis);

  // Signal-specific variable wins over the generic one, key by key; options win over both.
  const headers = {
    ...parseHeaderList(env.OTEL_EXPORTER_OTLP_HEADERS),
    ...parseHeaderList(
      signal === "logs"
        ? env.OTEL_EXPORTER_OTLP_LOGS_HEADERS
        : env.OTEL_EXPORTER_OTLP_TRACES_HEADERS,
    ),
    ...otlp?.headers,
  };
  return Object.freeze({
    url,
    headers: Object.freeze(headers),
    timeoutMillis,
    compression: resolveCompression(
      otlp?.compression,
      signal === "logs"
        ? env.OTEL_EXPORTER_OTLP_LOGS_COMPRESSION
        : env.OTEL_EXPORTER_OTLP_TRACES_COMPRESSION,
      env.OTEL_EXPORTER_OTLP_COMPRESSION,
      url,
    ),
  });
}

const METRICS_PATH = "/v1/metrics";
export const DEFAULT_METRIC_EXPORT_INTERVAL_MILLIS = 60_000;

/**
 * The `metrics` option (P6-02). Throws on a wrong shape, like the other options. Export needs
 * trace export on (`resolveOtlp` not `false`) and a metrics URL: `export.otlp.endpoint` plus
 * `/v1/metrics`, else `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT` as given, else
 * `OTEL_EXPORTER_OTLP_ENDPOINT` plus `/v1/metrics`. A traces URL set alone
 * (`OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`) implies no metrics URL. `OTEL_METRIC_EXPORT_INTERVAL`
 * that is not a positive integer is ignored (the default applies), as the specification says for
 * environment variables.
 */
export function resolveMetrics(
  options: NestrixModuleOptions,
  env: Environment,
): ResolvedMetrics | false {
  const m = options.metrics;
  if (m === false) return false;
  if (m !== undefined && (m === null || typeof m !== "object")) {
    invalid("metrics must be false or an object");
  }
  const runtime = m?.runtime ?? true;
  if (typeof runtime !== "boolean")
    invalid("metrics.runtime must be a boolean");
  const exportOn = m?.export ?? true;
  if (typeof exportOn !== "boolean")
    invalid("metrics.export must be a boolean");

  let exportTo: ResolvedMetricExport | false = false;
  const traces = exportOn ? resolveOtlp(options, env) : false;
  if (traces !== false) {
    const otlp = options.export?.otlp || undefined;
    const optionEndpoint = blank(otlp?.endpoint);
    const metricsEnv = blank(env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT);
    const genericEnv = blank(env.OTEL_EXPORTER_OTLP_ENDPOINT);
    const withMetricsPath = (base: string) =>
      `${base.replace(/\/+$/, "")}${METRICS_PATH}`;
    let url: string | undefined;
    if (optionEndpoint) url = withMetricsPath(optionEndpoint);
    else if (metricsEnv) url = metricsEnv;
    else if (genericEnv) url = withMetricsPath(genericEnv);
    if (url !== undefined) {
      const interval = Number(blank(env.OTEL_METRIC_EXPORT_INTERVAL));
      exportTo = Object.freeze({
        url,
        headers: Object.freeze({
          ...parseHeaderList(env.OTEL_EXPORTER_OTLP_HEADERS),
          ...parseHeaderList(env.OTEL_EXPORTER_OTLP_METRICS_HEADERS),
          ...otlp?.headers,
        }),
        timeoutMillis: traces.timeoutMillis,
        compression: resolveCompression(
          otlp?.compression,
          env.OTEL_EXPORTER_OTLP_METRICS_COMPRESSION,
          env.OTEL_EXPORTER_OTLP_COMPRESSION,
          url,
        ),
        intervalMillis:
          Number.isInteger(interval) && interval > 0
            ? interval
            : DEFAULT_METRIC_EXPORT_INTERVAL_MILLIS,
      });
    }
  }
  return Object.freeze({ runtime, export: exportTo });
}

const PATH_CHARACTERS = /^[A-Za-z0-9._~/-]+$/;

/** The validated path, or an error message. */
function resolveUiPath(path: unknown): { path: string } | { error: string } {
  if (path === undefined) return { path: DEFAULT_UI_PATH };
  if (typeof path !== "string") return { error: "ui.path must be a string" };
  const trimmed = path.endsWith("/") ? path.slice(0, -1) : path;
  if (!trimmed.startsWith("/")) return { error: "ui.path must start with /" };
  if (!PATH_CHARACTERS.test(trimmed)) {
    return {
      error: "ui.path may contain only A-Z a-z 0-9 . _ ~ / - characters",
    };
  }
  // `/` alone would put the dashboard over the whole app; `//x` would make the redirect after the
  // token exchange protocol-relative (`Location: //x/`); `.` and `..` segments are rewritten by
  // browsers, so routes and the cookie's Path would never match what the browser requests.
  const segments = trimmed.slice(1).split("/");
  if (segments.some((s) => s === "" || s === "." || s === "..")) {
    return {
      error: "ui.path must not be /, or contain an empty, . or .. segment",
    };
  }
  return { path: trimmed };
}

function resolveUiAuth(
  auth: unknown,
): { auth: ResolvedUiAuth | undefined } | { error: string } {
  if (auth === undefined) return { auth: undefined };
  if (auth === null || typeof auth !== "object") {
    return { error: "ui.auth must be { token } or { authorize(request) }" };
  }
  const { token, authorize } = auth as {
    token?: unknown;
    authorize?: unknown;
  };
  if (token !== undefined && authorize !== undefined) {
    return { error: "ui.auth must have token or authorize, not both" };
  }
  if (token !== undefined) {
    if (typeof token !== "string" || token.length < MIN_UI_TOKEN_LENGTH) {
      return {
        error: `ui.auth.token must be a string of at least ${MIN_UI_TOKEN_LENGTH} characters`,
      };
    }
    return {
      auth: Object.freeze({ kind: "token", ...secretDigests("token", token) }),
    };
  }
  if (authorize !== undefined) {
    if (typeof authorize !== "function") {
      return { error: "ui.auth.authorize must be a function" };
    }
    return {
      auth: Object.freeze({
        kind: "custom",
        authorize: authorize as (request: unknown) => unknown,
        thisArg: auth,
      }),
    };
  }
  return { error: "ui.auth must be { token } or { authorize(request) }" };
}

function uiOff(
  reason: UiOffReason,
  severity: "info" | "error",
  message: string,
): ResolvedUiOff {
  return Object.freeze({ mode: "off", reason, severity, message });
}

function uiInvalid(error: string): ResolvedUiOff {
  return uiOff(
    "invalid",
    "error",
    `Nestrix dashboard: off. Invalid option: ${error}. The application starts without the dashboard.`,
  );
}

/**
 * The static half of the mode table. Never throws: a bad `ui` value turns the dashboard off with
 * an error to log, and the application starts (architecture §4.7). `NODE_ENV` comes from `env`,
 * the same object the module factory passes for every other variable.
 */
export function resolveUi(ui: unknown, env: Environment): ResolvedUi {
  try {
    return resolveUiUnguarded(ui, env);
  } catch {
    // A throwing getter or proxy on the option. The message names no option value.
    return uiInvalid("ui could not be read");
  }
}

function resolveUiUnguarded(ui: unknown, env: Environment): ResolvedUi {
  if (ui === false) {
    return uiOff("disabled", "info", "Nestrix dashboard: off (ui: false).");
  }
  let o: {
    enabled?: unknown;
    path?: unknown;
    auth?: unknown;
    startupToken?: unknown;
    profiler?: unknown;
    logs?: unknown;
  };
  if (ui === undefined || ui === "auto") o = {};
  else if (ui !== null && typeof ui === "object") o = ui;
  else return uiInvalid("ui must be false, 'auto' or an object");

  const enabled = o.enabled === undefined ? "auto" : o.enabled;
  if (enabled === false) {
    return uiOff(
      "disabled",
      "info",
      "Nestrix dashboard: off (ui.enabled: false).",
    );
  }
  if (enabled !== true && enabled !== "auto") {
    return uiInvalid("ui.enabled must be true, false or 'auto'");
  }

  const path = resolveUiPath(o.path);
  if ("error" in path) return uiInvalid(path.error);
  const auth = resolveUiAuth(o.auth);
  if ("error" in auth) return uiInvalid(auth.error);
  const startupToken = o.startupToken === undefined ? true : o.startupToken;
  if (typeof startupToken !== "boolean") {
    return uiInvalid("ui.startupToken must be a boolean");
  }
  const profiler = o.profiler === undefined ? true : o.profiler;
  if (typeof profiler !== "boolean") {
    return uiInvalid("ui.profiler must be a boolean");
  }
  const logs = o.logs === undefined ? true : o.logs;
  if (typeof logs !== "boolean") {
    return uiInvalid("ui.logs must be a boolean");
  }

  if (enabled === true) {
    if (!auth.auth) {
      return uiOff(
        "missing-auth",
        "error",
        "Nestrix dashboard: off. ui.enabled is true but ui.auth is missing; set ui.auth to { token } (at least 32 characters) or { authorize(request) }. The application starts without the dashboard.",
      );
    }
    return Object.freeze({
      mode: "enabled",
      path: path.path,
      auth: auth.auth,
      profiler,
      logs,
    });
  }

  // 'auto': only `development` or unset. An empty string is set, and is not `development`.
  const nodeEnv = env.NODE_ENV;
  if (nodeEnv !== undefined && nodeEnv !== "development") {
    return uiOff(
      "node-env",
      "info",
      `Nestrix dashboard: off, because NODE_ENV is ${JSON.stringify(nodeEnv)} and ui is 'auto', which serves it only when NODE_ENV is development or unset. ui: { enabled: true, auth } serves it in any environment.`,
    );
  }
  return Object.freeze({
    mode: "auto",
    path: path.path,
    startupToken,
    auth: auth.auth,
    // Starting a capture changes state, so it needs a positive authentication (P7-02): the
    // startup token or `auth`. `startupToken: false` without `auth` keeps the read-only dashboard.
    profiler: profiler && (startupToken || auth.auth !== undefined),
    logs,
  });
}

const MAX_SERVICE_VERSION = 255;

/**
 * `service.version` (D-63), first set value wins: the `serviceVersion` option, then
 * `resourceAttributes['service.version']` (also explicit), then `service.version` in
 * `OTEL_RESOURCE_ATTRIBUTES`, then `GIT_SHA`, then `npm_package_version`. Blank values are
 * skipped. Throws when `serviceVersion` is given and is not a string.
 * Longer than 255 characters throws, the dashboard's `release` filter limit.
 */
export function resolveServiceVersion(
  options: Pick<NestrixModuleOptions, "serviceVersion" | "resourceAttributes">,
  env: Environment,
): string | undefined {
  const option: unknown = options.serviceVersion;
  if (option !== undefined && typeof option !== "string") {
    invalid(`serviceVersion must be a string, got ${typeof option}`);
  }
  if (typeof option === "string" && option.length > MAX_SERVICE_VERSION) {
    invalid(
      `serviceVersion must be at most ${MAX_SERVICE_VERSION} characters, got ${option.length}`,
    );
  }
  const fromAttributes = options.resourceAttributes?.["service.version"];
  return (
    blank(option as string | undefined) ??
    (typeof fromAttributes === "string" ||
    typeof fromAttributes === "number" ||
    typeof fromAttributes === "boolean"
      ? blank(String(fromAttributes))
      : undefined) ??
    blank(
      parseResourceAttributesEnv(env.OTEL_RESOURCE_ATTRIBUTES)?.[
        "service.version"
      ],
    ) ??
    blank(env.GIT_SHA) ??
    blank(env.npm_package_version)
  );
}

/** The `user` option: a function or absent. Throws on anything else. */
export function resolveUser(user: unknown): NestrixUserFunction | undefined {
  if (user === undefined) return undefined;
  if (typeof user !== "function") {
    invalid(`user must be a function, got ${typeof user}`);
  }
  return user as NestrixUserFunction;
}

/** The `context` option (D-102): a function or absent. Throws on anything else. */
export function resolveContext(
  value: unknown,
): NestrixContextFunction | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "function") {
    invalid(`context must be a function, got ${typeof value}`);
  }
  return value as NestrixContextFunction;
}

/**
 * `contextPropagation` (D-102): `{ keys, outgoing? }`, each key a valid trace attribute name, at
 * most 16. Absent: no keys. Throws at `forRoot()` on anything else.
 */
export function resolveContextPropagation(
  value: unknown,
): ResolvedOptions["contextPropagation"] {
  if (value === undefined || value === null) {
    return Object.freeze({ keys: Object.freeze([]), outgoing: false });
  }
  if (typeof value !== "object" || Array.isArray(value)) {
    invalid("contextPropagation must be an object { keys, outgoing? }");
  }
  const v = value as { keys?: unknown; outgoing?: unknown };
  const keys = resolveStringList("contextPropagation.keys", v.keys ?? []);
  if (keys.length > MAX_PROPAGATED_KEYS) {
    invalid(
      `contextPropagation.keys must list at most ${MAX_PROPAGATED_KEYS} keys`,
    );
  }
  for (const key of keys) {
    const problem = traceAttributeKeyProblem(key);
    if (problem !== undefined) {
      invalid(`contextPropagation.keys: ${JSON.stringify(key)} ${problem}`);
    }
  }
  checkBoolean("contextPropagation.outgoing", v.outgoing);
  return Object.freeze({
    keys: Object.freeze([...new Set(keys)]),
    outgoing: v.outgoing === true,
  });
}

/** `export.onFailure` (D-110): a function or absent. Throws on anything else. */
export function resolveOnFailure(
  onFailure: unknown,
): NestrixExportFailureCallback | undefined {
  if (onFailure === undefined) return undefined;
  if (typeof onFailure !== "function") {
    invalid(`export.onFailure must be a function, got ${typeof onFailure}`);
  }
  return onFailure as NestrixExportFailureCallback;
}

function checkBoolean(name: string, value: unknown): void {
  if (value !== undefined && typeof value !== "boolean") {
    invalid(`${name} must be a boolean, got ${typeof value}`);
  }
}

/**
 * `integrations` (P3-01): `pg` defaults to `true` (on when installed), `mysql2` and `ioredis` to
 * `false` (D-49). `pg` takes `true` or `{ poolWaitThresholdMillis, rootSpans, transactions }` (D-98,
 * default 5; D-115; D-119, default `true`), `mysql2` and `ioredis` take `true` or `{ rootSpans }` (D-60, D-115). `rootSpans`
 * defaults to `false`: a query or command with no active span gets no span. Anything else throws
 * at `forRoot()`.
 */
export function resolveIntegrations(
  integrations: NestrixIntegrationsOptions | undefined,
): ResolvedIntegrations {
  if (
    integrations !== undefined &&
    (integrations === null || typeof integrations !== "object")
  ) {
    invalid("integrations must be an object");
  }
  const i = integrations ?? {};
  let pg: ResolvedIntegrations["pg"] = false;
  const p: unknown = i.pg;
  const pgShape =
    "integrations.pg must be a boolean or { poolWaitThresholdMillis?: number | false, rootSpans?: boolean, transactions?: boolean }";
  if (p === true || p === undefined) {
    pg = Object.freeze({
      poolWaitThresholdMillis: 5,
      rootSpans: false,
      transactions: true,
    });
  } else if (p !== false) {
    if (p === null || typeof p !== "object" || Array.isArray(p))
      invalid(pgShape);
    const given: unknown = (p as { poolWaitThresholdMillis?: unknown })
      .poolWaitThresholdMillis;
    const threshold: unknown = given === undefined ? 5 : given;
    if (
      threshold !== false &&
      (typeof threshold !== "number" ||
        !Number.isFinite(threshold) ||
        threshold < 0)
    ) {
      invalid(
        `integrations.pg.poolWaitThresholdMillis must be false or a finite number of at least 0, got ${String(threshold)}`,
      );
    }
    const rootSpans = (p as { rootSpans?: unknown }).rootSpans;
    checkBoolean("integrations.pg.rootSpans", rootSpans);
    const transactions = (p as { transactions?: unknown }).transactions;
    checkBoolean("integrations.pg.transactions", transactions);
    pg = Object.freeze({
      poolWaitThresholdMillis: threshold as number | false,
      rootSpans: rootSpans === true,
      transactions: transactions !== false,
    });
  }
  return Object.freeze({
    pg,
    mysql2: rootSpansOption("mysql2", i.mysql2),
    ioredis: rootSpansOption("ioredis", i.ioredis),
  });
}

/** `mysql2` and `ioredis`: off by default; `true` or `{ rootSpans?: boolean }` (D-60, D-115). */
function rootSpansOption(
  name: "mysql2" | "ioredis",
  value: unknown,
): false | { readonly rootSpans: boolean } {
  if (value === undefined || value === false) return false;
  if (value === true) return Object.freeze({ rootSpans: false });
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    invalid(
      `integrations.${name} must be a boolean or { rootSpans?: boolean }`,
    );
  }
  const rootSpans = (value as { rootSpans?: unknown }).rootSpans;
  checkBoolean(`integrations.${name}.rootSpans`, rootSpans);
  return Object.freeze({ rootSpans: rootSpans === true });
}

const DECIMAL = /^(?:\d+(?:\.\d*)?|\.\d+)$/;

/**
 * `NESTRIX_SAMPLE_RATE` (issue #43): a decimal from 0 to 1, read only when `sampleRate` is not set
 * in code; blank or unset is `undefined`. Anything else is a startup error naming the variable, as
 * an invalid `sampleRate` is: a typo must not silently export everything (D-69's reason).
 */
function sampleRateFromEnv(env: Environment): number | undefined {
  const raw = blank(env.NESTRIX_SAMPLE_RATE);
  if (raw === undefined) return undefined;
  const value = DECIMAL.test(raw) ? Number(raw) : Number.NaN;
  if (!(value >= 0 && value <= 1)) {
    invalid(
      `NESTRIX_SAMPLE_RATE must be a number from 0 to 1 (for example 0.1), got ${JSON.stringify(raw.slice(0, 40))}`,
    );
  }
  return value;
}

/** `sampling` (D-100) with defaults applied. Throws on an invalid value. */
function resolveSampling(
  option: NestrixModuleOptions["sampling"],
): ResolvedOptions["sampling"] {
  if (option !== undefined && (option === null || typeof option !== "object")) {
    invalid("sampling must be an object");
  }
  const keepErrors = option?.keepErrors ?? true;
  checkBoolean("sampling.keepErrors", keepErrors);
  const slow: unknown = option?.keepSlowerThanMs ?? false;
  if (
    slow !== false &&
    (typeof slow !== "number" || !Number.isFinite(slow) || slow <= 0)
  ) {
    invalid(
      `sampling.keepSlowerThanMs must be false or a positive number of milliseconds, got ${String(slow)}`,
    );
  }
  return Object.freeze({
    keepErrors,
    keepSlowerThanMs: slow as number | false,
  });
}

/**
 * Pure: options and an environment object in, fully defaulted and frozen options out.
 * Throws on invalid options; that is a startup error, not a request-path failure.
 * `NESTRIX_ENABLED=false` in `env` overrides `enabled: true` (a kill switch).
 */
/** The OTLP header variables that also take a `<name>_FILE` form (#62, D-111). */
const HEADER_VARIABLES = [
  "OTEL_EXPORTER_OTLP_HEADERS",
  "OTEL_EXPORTER_OTLP_TRACES_HEADERS",
  "OTEL_EXPORTER_OTLP_LOGS_HEADERS",
  "OTEL_EXPORTER_OTLP_METRICS_HEADERS",
] as const;

/**
 * #62 (D-111): `env` with each OTLP header variable that is unset or blank filled from the file
 * named by `<name>_FILE` (a Docker or Kubernetes secret), read once here, the whole content
 * trimmed, same `key=value,...` format. The variable itself wins when both are set. A file that
 * cannot be read, or is empty, logs one error (naming the variable and the path, never the
 * content) and the export runs without those headers: telemetry must not stop the app from
 * starting. Never throws.
 */
export function withHeaderFiles(
  env: Environment,
  readFile: (path: string) => string = (path) => readFileSync(path, "utf8"),
): Environment {
  let out: Record<string, string | undefined> | undefined;
  for (const name of HEADER_VARIABLES) {
    const fileVar = `${name}_FILE`;
    const path = blank(env[fileVar])?.trim();
    if (path === undefined || blank(env[name]) !== undefined) continue;
    let text: string;
    try {
      text = readFile(path).trim();
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      logErrorOnce(
        `env.${fileVar}`,
        `${fileVar} names "${path}", which could not be read (${typeof code === "string" ? code : "error"}). Spans, logs and metrics are exported without the headers it holds.`,
      );
      continue;
    }
    if (text === "") {
      logErrorOnce(
        `env.${fileVar}`,
        `${fileVar} names "${path}", which is empty. Spans, logs and metrics are exported without the headers it would hold.`,
      );
      continue;
    }
    out ??= { ...env };
    out[name] = text;
  }
  return out ?? env;
}

export function resolveOptions(
  options: NestrixModuleOptions | undefined,
  environment: Environment,
): ResolvedOptions {
  const o = options ?? {};
  // Read only when something may export: a disabled Nestrix logs nothing about a secret file.
  const env =
    o.enabled === false ||
    o.export?.otlp === false ||
    isDisabledByEnv(environment)
      ? environment
      : withHeaderFiles(environment);

  const sampleRate = o.sampleRate ?? sampleRateFromEnv(env) ?? 1;
  if (
    typeof sampleRate !== "number" ||
    Number.isNaN(sampleRate) ||
    sampleRate < 0 ||
    sampleRate > 1
  ) {
    invalid(`sampleRate must be between 0 and 1, got ${String(sampleRate)}`);
  }
  const sampling = resolveSampling(o.sampling);

  const maxSpansPerTrace: unknown =
    o.maxSpansPerTrace ?? DEFAULT_MAX_SPANS_PER_TRACE;
  if (
    maxSpansPerTrace !== false &&
    (typeof maxSpansPerTrace !== "number" ||
      !Number.isSafeInteger(maxSpansPerTrace) ||
      maxSpansPerTrace < MIN_MAX_SPANS_PER_TRACE)
  ) {
    invalid(
      `maxSpansPerTrace must be false or an integer of at least ${MIN_MAX_SPANS_PER_TRACE}, got ${String(maxSpansPerTrace)}`,
    );
  }

  const queue = { ...DEFAULT_QUEUE, ...o.export?.queue };
  checkPositiveInteger("export.queue.maxQueueSize", queue.maxQueueSize);
  checkPositiveInteger(
    "export.queue.maxExportBatchSize",
    queue.maxExportBatchSize,
  );
  checkPositiveInteger(
    "export.queue.scheduledDelayMillis",
    queue.scheduledDelayMillis,
  );
  if (queue.maxExportBatchSize > queue.maxQueueSize) {
    invalid(
      `export.queue.maxExportBatchSize (${queue.maxExportBatchSize}) must not exceed export.queue.maxQueueSize (${queue.maxQueueSize})`,
    );
  }

  const store = {
    maxTraces: o.store?.maxTraces ?? DEFAULT_STORE.maxTraces,
    maxBytes: o.store?.maxBytes ?? DEFAULT_STORE.maxBytes,
  };
  checkPositiveInteger("store.maxTraces", store.maxTraces);
  checkPositiveInteger("store.maxBytes", store.maxBytes);

  const enabled = o.enabled !== false && !isDisabledByEnv(env);

  const resolved: ResolvedOptions = {
    enabled,
    serviceName: blank(o.serviceName) ?? blank(env.OTEL_SERVICE_NAME),
    serviceVersion: resolveServiceVersion(o, env),
    user: resolveUser(o.user),
    context: resolveContext(o.context),
    contextPropagation: resolveContextPropagation(o.contextPropagation),
    resourceAttributes: Object.freeze({ ...o.resourceAttributes }),
    sampleRate,
    sampling,
    maxSpansPerTrace: maxSpansPerTrace as number | false,
    export: Object.freeze({
      otlp: resolveOtlp(o, env),
      queue: Object.freeze(queue),
      profiler: resolveRemoteProfiler(o, env),
      onFailure: resolveOnFailure(o.export?.onFailure),
    }),
    ignore: Object.freeze({
      paths: Object.freeze([...(o.ignore?.paths ?? [])]),
      outgoing: Object.freeze([...(o.ignore?.outgoing ?? [])]),
    }),
    http: resolveHttp(o.http),
    redact: o.redact,
    otelResourceAttributes: blank(env.OTEL_RESOURCE_ATTRIBUTES),
    ui: resolveUi(o.ui, env),
    store: Object.freeze(store),
    logs: Object.freeze({
      export: o.logs?.export === true,
      // Same rule as metrics (D-69): only when trace export resolves; a logs endpoint alone is not enough.
      otlp:
        o.logs?.export === true && resolveOtlp(o, env) !== false
          ? resolveOtlp(o, env, "logs")
          : false,
    }),
    methods: resolveMethods(o.methods),
    metrics: resolveMetrics(o, env),
    integrations: resolveIntegrations(o.integrations),
    errors: resolveErrors(o.errors),
  };
  return Object.freeze(resolved);
}

function resolveStringList(name: string, value: unknown): readonly string[] {
  if (value === undefined) return Object.freeze([]);
  if (!Array.isArray(value) || value.some((v) => typeof v !== "string")) {
    invalid(`${name} must be an array of strings`);
  }
  return Object.freeze([...(value as string[])]);
}

/**
 * `http` (P1-02; D-97 for `recordPath`, `redactPathParams`, `redactOutgoingPath`). The header and
 * query lists are kept as given (they were never validated, and still are not); the D-97 options
 * throw at `forRoot()` on a value they cannot use.
 */
export function resolveHttp(http: unknown): ResolvedOptions["http"] {
  // `null` is treated like `undefined` (it was accepted before D-97).
  if (http !== undefined && http !== null && typeof http !== "object") {
    invalid("http must be an object");
  }
  const h = (http ?? {}) as NonNullable<NestrixModuleOptions["http"]>;
  const recordPath: unknown = h.recordPath ?? "raw";
  if (recordPath !== "raw" && recordPath !== "template") {
    invalid(`http.recordPath must be 'raw' or 'template'`);
  }
  let redactOutgoingPath: readonly OutgoingPathRedactor[] = Object.freeze([]);
  const outgoing: unknown = h.redactOutgoingPath;
  if (outgoing !== undefined) {
    if (!Array.isArray(outgoing)) {
      invalid("http.redactOutgoingPath must be an array");
    }
    const compiled = compileOutgoingPathRedactors(outgoing);
    if ("error" in compiled) invalid(compiled.error);
    redactOutgoingPath = Object.freeze(compiled);
  }
  return Object.freeze({
    requestHeaders: Object.freeze([...(h.requestHeaders ?? [])]),
    responseHeaders: Object.freeze([...(h.responseHeaders ?? [])]),
    redactQueryKeys: Object.freeze([...(h.redactQueryKeys ?? [])]),
    recordPath,
    redactPathParams: resolveStringList(
      "http.redactPathParams",
      h.redactPathParams,
    ),
    redactOutgoingPath,
  });
}

function isClass(fn: unknown): boolean {
  try {
    return /^class[\s{]/.test(Function.prototype.toString.call(fn));
  } catch {
    return false;
  }
}

/** `errors` (D-94) with defaults applied. Throws on an invalid value. */
export function resolveErrors(errors: unknown): {
  readonly expected: ExpectedRule;
} {
  if (errors === undefined) return Object.freeze({ expected: undefined });
  if (errors === null || typeof errors !== "object") {
    invalid("errors must be an object");
  }
  const expected: unknown = (errors as { expected?: unknown }).expected;
  if (expected === undefined || expected === false) {
    return Object.freeze({ expected });
  }
  if (typeof expected === "function") {
    // A bare class is a mistake for `[SomeClass]`: called as a predicate it would throw every time.
    if (isClass(expected)) {
      invalid(
        "errors.expected must be an array to match classes: write [SomeError], not SomeError",
      );
    }
    return Object.freeze({
      expected: expected as (exception: unknown) => boolean | undefined,
    });
  }
  if (!Array.isArray(expected)) {
    invalid(
      "errors.expected must be false, a function or an array of classes, class names or RegExps",
    );
  }
  for (const m of expected as unknown[]) {
    // A class has an object `prototype`; an arrow function (a predicate put in the array) has
    // none, and `instanceof` would throw on every exception.
    const isConstructor =
      typeof m === "function" &&
      typeof (m as { prototype?: unknown }).prototype === "object" &&
      (m as { prototype?: unknown }).prototype !== null;
    if (typeof m !== "string" && !isConstructor && !(m instanceof RegExp)) {
      invalid(
        "errors.expected entries must be a class, a class name or a RegExp (pass a predicate on its own, not in the array)",
      );
    }
  }
  return Object.freeze({
    expected: Object.freeze([...(expected as ClassMatcher[])]),
  });
}

const ENHANCER_KINDS: readonly NestrixEnhancerKind[] = [
  "guard",
  "pipe",
  "interceptor",
  "filter",
];

function resolveClassMatchers(
  name: string,
  value: unknown,
): readonly ClassMatcher[] {
  if (value === undefined) return Object.freeze([]);
  if (!Array.isArray(value)) invalid(`${name} must be an array`);
  for (const m of value) {
    if (
      typeof m !== "string" &&
      typeof m !== "function" &&
      !(m instanceof RegExp)
    ) {
      invalid(`${name} entries must be a class, a class name or a RegExp`);
    }
  }
  return Object.freeze([...(value as ClassMatcher[])]);
}

/** `methods` (level 2, P3-02) with defaults applied. Throws on an invalid value. */
export function resolveMethods(methods: unknown): ResolvedMethods {
  if (methods === undefined) return DEFAULT_METHODS;
  if (methods === false) return DISABLED_METHODS;
  if (methods === "entry") return ENTRY_METHODS;
  if (methods === null || typeof methods !== "object") {
    invalid("methods must be false, 'entry' or an object");
  }
  const m = methods as {
    include?: unknown;
    exclude?: unknown;
    enhancers?: unknown;
    minDurationMs?: unknown;
  };
  let enhancers: readonly NestrixEnhancerKind[];
  if (m.enhancers === undefined || m.enhancers === false) enhancers = [];
  else if (m.enhancers === true) enhancers = ENHANCER_KINDS;
  else if (Array.isArray(m.enhancers)) {
    for (const k of m.enhancers) {
      if (!ENHANCER_KINDS.includes(k as NestrixEnhancerKind)) {
        invalid(
          `methods.enhancers entries must be one of ${ENHANCER_KINDS.join(", ")}, got ${String(k)}`,
        );
      }
    }
    enhancers = [...new Set(m.enhancers as NestrixEnhancerKind[])];
  } else {
    invalid(
      "methods.enhancers must be a boolean or an array of enhancer kinds",
    );
  }
  const minDurationMs = m.minDurationMs ?? 0;
  if (
    typeof minDurationMs !== "number" ||
    !Number.isFinite(minDurationMs) ||
    minDurationMs < 0
  ) {
    invalid(
      `methods.minDurationMs must be a finite number of at least 0, got ${String(minDurationMs)}`,
    );
  }
  return Object.freeze({
    enabled: true,
    entriesOnly: false,
    include: resolveClassMatchers("methods.include", m.include),
    exclude: resolveClassMatchers("methods.exclude", m.exclude),
    enhancers: Object.freeze([...enhancers]),
    minDurationMs,
  });
}
