# Configuration reference

This page lists every option of `NestrixModule` and every environment variable the package reads, with their defaults.

Every option is optional. `NestrixModule.forRoot(options?)` and the object `forRootAsync`'s factory returns take the same shape. Invalid values (a `sampleRate` outside 0 to 1, a non-positive queue size) throw: with `forRoot` when `forRoot()` is called, with `forRootAsync` when the factory's result is resolved during `NestFactory.create`. The exception is `ui`, which never throws; an invalid value leaves the dashboard off and logs an error.

A table is checked against `packages/nestjs/src/options.ts` by `docs-site/scripts/check-options.mjs` on every docs build: an option added there and missing here fails the build.

## Top level

| Option | Default | Description |
|---|---|---|
| `enabled` | `true` | `false` registers nothing at all. `NESTRIX_ENABLED=false` (or `0`) in the environment does the same and wins over `enabled: true`: it is a kill switch. With `forRootAsync`, `enabled: false` from the factory leaves the providers registered but inert; to also leave method wrappers out, pass `instrument: nestrixInstrumentIf(enabled)` ([Levels](../guide/levels.md#level-2-method-spans)). |
| `serviceName` | `OTEL_SERVICE_NAME`, then the SDK's default | The `service.name` resource attribute. |
| `serviceVersion` | first set of: `resourceAttributes['service.version']`, `service.version` in `OTEL_RESOURCE_ATTRIBUTES`, `GIT_SHA`, `npm_package_version` | The release every trace is tagged with. Blank values are skipped. Ignored when your app owns the SDK. |
| `user` | none (off) | Reads the user behind a request, recorded as `user.id` on the server span. Called once per recorded request as the response closes (below `sampleRate` 1 that is every request while `sampling` can keep one), with the request object guards get. Must be synchronous; return a string or number (cut to 256 characters) or `undefined`. A throw, a promise or any other result records nothing and is counted. Goes through `redact`. |
| `context` | none (off) | Reads attributes of a request (`{ 'tenant.id': ..., 'app.client_id': ... }`), set on the server span. Read like `user`: synchronous, once per sampled request after guards (earlier when the handler queues a job). Values: strings (cut to 256 characters), finite numbers, booleans; `undefined` skips a key. At most 32 keys; Nestrix's and the semantic conventions' prefixes (`nestrix.`, `http.`, `url.`, `exception.`, ...) and `user.id` are refused. Failures record nothing and are counted. Goes through `redact`. `setTraceAttributes()` does the same from a job or a scheduled tick. Filter with `attr.<key>=<value>`. |
| `contextPropagation` | `{ keys: [] }` | `{ keys, outgoing? }`: the `context` and `setTraceAttributes()` keys (at most 16) carried as W3C baggage in BullMQ job metadata, read back by a worker that lists the same keys. `outgoing: true` also sends them in the `baggage` header of outgoing HTTP requests, to every downstream service. |
| `resourceAttributes` | none | Extra resource attributes. `OTEL_RESOURCE_ATTRIBUTES` is honoured too; these win. Ignored when your app owns the SDK. |
| `sampleRate` | `NESTRIX_SAMPLE_RATE`, else `1` | Head sampling ratio for new root traces, 0 to 1, as `ParentBased(TraceIdRatioBased(sampleRate))`, so an incoming `traceparent` decides for its trace, sampled or not. Below 1, a new trace the ratio leaves out is still recorded until its local root (the request, the job) ends, then exported when a `sampling` rule keeps it and dropped otherwise; `traceparent` sent to other services carries the ratio's decision. Every exported local root carries `nestrix.sampling.probability` (the ratio, or `1` when a rule kept it); the standalone server weights its route counts by it. Ignored when your app owns the SDK. |
| `sampling.keepErrors` | `true` | Below `sampleRate` 1, export every trace in which a span failed (status error, unless every exception on it is expected). Ignored when your app owns the SDK. |
| `sampling.keepSlowerThanMs` | `false` | Below `sampleRate` 1, export every trace whose local root took longer than this many milliseconds (a positive number). Ignored when your app owns the SDK. |
| `maxSpansPerTrace` | `10000` | Most spans one trace records in this process: an integer of at least `100`, or `false` for no limit. Past it a span and its children are not recorded but counted by kind (`db`, `http-out`, `redis`, `messaging`, `app`, `other`), and the counts are written on the trace's local root span as `nestrix.trace.spans_dropped` and `nestrix.trace.spans_dropped.<kind>`. Route and class statistics still count every call. A `traceparent` sent from a span that was not recorded has the sampled flag off. When your app owns the SDK, only Nestrix's own spans are limited and your sampler decides the rest. See [Large traces](#large-traces-maxspanspertrace). |
| `methods` | an object | Method spans (level 2). See [`methods`](#methods). |
| `integrations` | an object | Database and cache spans (level 3). See [`integrations`](#integrations). |
| `export` | an object | OTLP export and its queue. See [`export`](#export). |
| `ignore` | none | Requests that get no span. See [`ignore`](#ignore). |
| `http` | none | Extra allowlisted headers, redacted query keys and route parameters, and what `url.path` records. See [`http`](#http). |
| `redact` | none | A synchronous hook that sees every exported span and every span the dashboard stores. See [`redact`](#redact). |
| `ui` | `'auto'` | The embedded dashboard: `false`, `'auto'` or an object. See [`ui`](#ui). |
| `store` | an object | Limits of the dashboard's in-memory store. See [`store`](#store). |
| `logs` | `{ export: false }` | Log export over OTLP. See [`logs`](#logs). |
| `metrics` | on | Request-duration and runtime metrics. `false` records no metrics at all. See [`metrics`](#metrics). |
| `errors` | an object | Which recorded exceptions count as errors. See [`errors`](#errors). |

## Large traces (`maxSpansPerTrace`)

One background job that touches every row of a table can produce thousands or millions of spans in one trace. `maxSpansPerTrace` (default `10000`) caps what one trace records in each process; `false` turns the cap off.

- Past the cap, a span is not recorded and neither are its children. The trace keeps its first `maxSpansPerTrace` spans, root included.
- What was left out is counted by kind and written on the trace's local root span (the request's server span, or the job's span) when it ends: `nestrix.trace.spans_dropped` for the total and `nestrix.trace.spans_dropped.<kind>` per kind. The trace view reads these and says how many spans were omitted.
- Route statistics, the Classes view and the request-duration metric are counted before sampling and stay exact.
- A call made from a recorded span carries a sampled `traceparent` as usual. A call made from a span that was left out carries the trace id with the sampled flag off (`-00`), so the next service, following its parent's decision, records nothing for it. An OpenTelemetry sampler cannot mark a span that is not recorded as sampled. Each service applies its own cap.
- When your app owns the SDK, Nestrix caps only its own spans; a left-out Nestrix span is replaced by its parent, so work inside it is parented on the last recorded span and calls it makes still go out sampled. The counts go on the first Nestrix span of the trace in the process. When that span's parent is one of your own spans, later Nestrix spans under it keep sharing the same cap, and a later Nestrix span carries the counts; if no Nestrix span is open when the cap is exceeded (strictly sequential siblings), the number left out is not written anywhere.

## `methods`

Method spans need `instrument: NestrixInstrument` in `main.ts`; without it these options do nothing. Under `@nestjs/testing` they need Nest 12.7 or later ([Testing your app](/guide/testing)).

| Option | Default | Description |
|---|---|---|
| `methods` | an object, `'entry'` or `false` | `'entry'` makes spans only for methods that start work of their own (a scheduled run, a queue job, an outbox message), for less CPU. `false` turns all method spans off, and with them the traces of scheduled runs and outbox messages. |
| `methods.include` | none | Classes traced in addition to your own controllers, services, repositories and processors: a class, an exact name or a `RegExp`. |
| `methods.exclude` | none | Classes never traced, in the same forms. Wins over `include`. |
| `methods.enhancers` | `false` | `true` for guard, pipe, interceptor and filter spans, or an array such as `['guard']` for some. |
| `methods.minDurationMs` | `0` | Leaves out the span of a call that took less than this many milliseconds, did not fail and whose span nothing used while it ran (no child span, no log line, no attribute). `0.05` drops most trivial methods. The Classes page still counts every call. |

## `integrations`

| Option | Default | Description |
|---|---|---|
| `integrations.pg` | `true` | `pg` query spans and pool-wait metrics; on when `pg` is installed. `{ poolWaitThresholdMillis }`: a pool wait of at least this many milliseconds (default `5`) gets a `pg.pool.connect` span when no client was free; `false` for none, `0` for every acquisition that had to wait. `{ rootSpans: true }` also keeps queries that run outside any trace, as root spans (dropped by default since 0.9.0). `{ transactions: false }` leaves out `BEGIN`, `COMMIT`, `ROLLBACK`, `SAVEPOINT` and the like unless they fail. A `BEGIN` sent in one query with only `SET LOCAL` or `SELECT set_config('…', '…', true)` (row-level security) goes too; sent with any other statement it keeps its span. |
| `integrations.mysql2` | `false` | `mysql2` query spans. Opt-in: once on, mysql2 swallows an error from an event-emitter query that has no `'error'` listener. `{ rootSpans: true }` also keeps queries that run outside any trace (dropped by default since 0.9.0). |
| `integrations.ioredis` | `false` | `ioredis` command spans. Opt-in: once on, ioredis swallows the rejection of a failing command nobody awaits. `{ rootSpans: true }` also keeps commands that run outside any trace (dropped by default). |

## `export`

`export.otlp` is an object, or `false` to turn off all OTLP export (traces, logs and metrics) even when the environment sets an endpoint. The same `endpoint` and `headers` feed `/v1/traces`, `/v1/logs` and `/v1/metrics`.

| Option | Default | Description |
|---|---|---|
| `export.otlp.endpoint` | `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` (used as given), then `OTEL_EXPORTER_OTLP_ENDPOINT` | Base URL such as `http://localhost:4318`; `/v1/traces` is appended. With no endpoint anywhere, nothing is exported. |
| `export.otlp.headers` | `OTEL_EXPORTER_OTLP_HEADERS` and `OTEL_EXPORTER_OTLP_TRACES_HEADERS` | Headers sent with every export request, for example an API key. The option wins key by key; the traces variable wins over the generic one. |
| `export.otlp.timeoutMillis` | `10000` | Timeout per export request. Positive integer; validated only when an endpoint resolves. |
| `export.otlp.compression` | `OTEL_EXPORTER_OTLP_COMPRESSION` and its `_TRACES_`, `_LOGS_` and `_METRICS_` forms, then `gzip`; `none` when the endpoint is this machine (`localhost`, `127.x.x.x`, `[::1]`) | `"gzip"` or `"none"`, for the request bodies of all three signals. Every OTLP receiver must accept gzip. |
| `export.queue.maxQueueSize` | `2048` | Spans buffered before new ones are dropped (counted, and logged once). See [Sizing the export queue](/guide/logs-and-metrics#sizing-the-export-queue). |
| `export.queue.maxExportBatchSize` | `512` | Spans per export request; up to four requests are on the network at once while exports succeed. Must not exceed `maxQueueSize`. |
| `export.queue.scheduledDelayMillis` | `5000` | How often a partial batch is exported. A full batch is exported at once. |
| `export.profiler` | `false` | Lets the [standalone server](/guide/standalone-server#remote-cpu-profiling) take CPU profiles of this instance: it checks in every 15 s and uploads a capture an admin ordered. Needs `export.otlp.endpoint` or `OTEL_EXPORTER_OTLP_ENDPOINT` (a full traces URL alone is not enough). With a base from `OTEL_EXPORTER_OTLP_ENDPOINT` only `OTEL_EXPORTER_OTLP_HEADERS` and `export.otlp.headers` are sent, never `OTEL_EXPORTER_OTLP_TRACES_HEADERS`. A non-boolean throws. |
| `export.onFailure` | none | Called once per failed export of Nestrix's own OTLP pipeline (traces, logs and metrics), after the exporter's retries, with a frozen `{ signal, reason, httpStatus, error? }`. Synchronous; runs on the exporter's timer, never in a request. A throw or rejection is counted and logged once and never changes the export. Not called when the host's OpenTelemetry SDK owns the signal. Not a function throws. |

All three queue values must be positive integers.

## `ignore`

| Option | Default | Description |
|---|---|---|
| `ignore.paths` | none | Incoming requests that get no server span. Matched against the request path without the query string. A string must equal the path exactly: `"/health"` does not match `"/health/live"`. |
| `ignore.outgoing` | none | Outgoing requests that get no client span and no `traceparent`. Matched against the recorded `url.full` (credentials removed, listed query values already `REDACTED`; the path as sent, before `http.redactOutgoingPath`). A string is a **prefix**, for example `"https://o123.ingest.sentry.io/"`. |

A matcher is a string, a `RegExp` or a function that receives the path or URL and returns `true` to match. A matcher that throws counts as a match, and the failure is counted.

## `http`

The lists add to the [privacy defaults](/faq#privacy); they never replace them.

| Option | Default | Description |
|---|---|---|
| `http.requestHeaders` | none | Extra request headers recorded as `http.request.header.<name>`. |
| `http.responseHeaders` | none | Extra response headers recorded as `http.response.header.<name>`. |
| `http.redactQueryKeys` | none | Extra query-string keys whose values are replaced by `REDACTED`. |
| `http.recordPath` | `'raw'` | What the server span records as `url.path`. `'raw'`: the path as sent, with the values of `http.redactPathParams` written as `REDACTED`. `'template'`: the matched route template (`/invitations/:token`, the same value as `http.route`); a request that matched no route (a 404) records no `url.path`. `ignore.paths` always matches the raw path. |
| `http.redactPathParams` | none | Extra route parameter names (`token` for `/invitations/:token`) whose values are written as `REDACTED` in `url.path`, case-insensitive. Added to the default list (see Privacy). |
| `http.redactOutgoingPath` | none | Path patterns whose `:name` segments are written as `REDACTED` in an outgoing request's `url.full`: `'/v1/invitations/:token'`, or with an origin, `'https://api.example.com/v1/invitations/:token'`. `*` matches any one segment; other segments must be equal; a pattern matches the start of the path. A `RegExp` runs on the path, and each capture group (or the whole match) becomes `REDACTED`. |

## `redact`

`redact(span)` is called for every span Nestrix exports, after Nestrix's own redaction, and for every span the dashboard stores. It receives an editable copy with these fields:

| Field | Description |
|---|---|
| `name` | Read-only: edits are discarded. |
| `kind` | `SpanKind` as a number. Read-only. |
| `attributes` | Mutable. Delete a key to remove it, assign to rewrite it. |
| `events` | Each event has its own `name` and mutable `attributes` (an exception event's `exception.message` lives here). |
| `status` | Mutable. `status.code` is `SpanStatusCode` as a number (0 unset, 1 ok, 2 error); `status.message` is free text that often repeats an exception message. |

Return `false` to drop the span. It must be synchronous: a promise drops the span and counts a failure, as does a throw (fail closed). Links are not exposed; to keep them out, drop the span. It runs when a batch is exported, not in the request, so spans wait unredacted in the in-memory queue until then. It is not applied to what your exporters send when your app owns the SDK.

## `ui`

`ui` is `false` (no dashboard), `'auto'` (the same as `{}`) or an object. See [Security model](/guide/security).

| Option | Default | Description |
|---|---|---|
| `ui.enabled` | `'auto'` | `'auto'`: served only when `NODE_ENV` is `development` or unset, to loopback requests that carry the startup token cookie. `true`: served in any environment to requests that pass `auth`; without `auth` the dashboard stays off and an error is logged. `false`: off. |
| `ui.path` | `'/_nestrix'` | Where the dashboard is served, outside the global prefix and versioning. Starts with `/`; characters `A-Z a-z 0-9 . _ ~ / -`; not `/`, no empty, `.` or `..` segment. |
| `ui.auth` | none | `{ token }` or `{ authorize }`; not both. Required when `enabled` is `true`. With `'auto'` it applies in addition to the local-only rules. |
| `ui.auth.token` | none | At least 32 characters. Sent as `Authorization: Bearer <token>`, or exchanged once for a cookie at `<path>/auth?token=`. Compared in constant time. |
| `ui.auth.authorize` | none | `(request) => boolean \| Promise<boolean>`. Called for every dashboard request with the raw request, before any Nest guard. Only `true` allows; a throw, a rejection, any other value or no answer in 10 seconds denies. |
| `ui.startupToken` | `true` | `'auto'` mode only. `false` drops the startup token check and its log link; a same-host reverse proxy then exposes the dashboard when `NODE_ENV` is unset. |
| `ui.profiler` | `true` | The on-demand CPU [profiler](/guide/dashboard#profiler). Offered only where the dashboard is authenticated (`enabled: true`, or `'auto'` with the startup token or `auth`). `false` removes it and its routes. A non-boolean is an invalid `ui` value. |
| `ui.logs` | `true` | Keep `NestrixLogger` lines and `emitLog()` records next to their trace in the dashboard store ([Logs next to the trace](/guide/dashboard)). `false` keeps none; the logger still prints and the correlation ids are unchanged. A non-boolean is an invalid `ui` value. |

## `store`

Ignored while the dashboard is off.

| Option | Default | Description |
|---|---|---|
| `store.maxTraces` | `5000` | Traces the dashboard keeps. Positive integer. |
| `store.maxBytes` | `33554432` (32 MiB) | Estimated bytes of stored spans. Positive integer. |

## `logs`

| Option | Default | Description |
|---|---|---|
| `logs.export` | `false` | Send `NestrixLogger` and [`emitLog()`](/guide/logs-and-metrics#logs-from-your-own-logger) records over OTLP/HTTP to `/v1/logs` of the configured endpoint (`OTEL_EXPORTER_OTLP_LOGS_ENDPOINT` is honoured, but does not turn export on by itself). Like metrics, it runs only when Nestrix owns the trace provider and trace export is on; with a host-owned SDK Nestrix registers no `LoggerProvider` and logs one line saying so. Needs `@opentelemetry/sdk-logs` and `@opentelemetry/exporter-logs-otlp-http`; without them one log line says so. |

## `metrics`

| Option | Default | Description |
|---|---|---|
| `metrics.runtime` | `true` | Event-loop delay, V8 heap, RSS and CPU time as observable instruments. They start only once a real `MeterProvider` is registered. `false` keeps the request histogram only. |
| `metrics.export` | `true` | Export over OTLP/HTTP from Nestrix's own `MeterProvider`, when Nestrix owns the tracer provider, an endpoint is set and `@opentelemetry/sdk-metrics` and `@opentelemetry/exporter-metrics-otlp-http` are installed. `false` keeps recording through the API, so a `MeterProvider` your app registers still receives the metrics. |

## `errors`

| Option | Default | Description |
|---|---|---|
| `errors.expected` | an exception whose mapped status is below 500 | Expected exceptions are recorded on their span, marked `nestrix.exception.expected = true` and shown in the trace view, but are not error occurrences (error list, error groups, the trace's "has errors" marker). An array of classes (matched with `instanceof`), exact class names or `RegExp`s on the class name marks those expected as well; a synchronous function decides per exception (`true`, `false`, or `undefined` for the default; a throw counts as `undefined`); `false` makes nothing expected. Route error rates and SLOs follow the response status and do not change. See [Errors](/guide/errors). |

## Environment variables

| Variable | Effect |
|---|---|
| `NESTRIX_ENABLED` | `false` or `0` (any case) registers nothing at all, `NestrixInstrument` leaves instances untouched, and the OpenTelemetry SDK, exporters and dashboard code are not loaded. |
| `NESTRIX_SAMPLE_RATE` | Default for `sampleRate`, read only when `sampleRate` is not set in code: a decimal from 0 to 1 (`0.1`). Anything else is a startup error naming the variable; blank is unset. |
| `OTEL_SERVICE_NAME` | Default for `serviceName`. |
| `OTEL_RESOURCE_ATTRIBUTES` | `key=value,key2=value2`, merged into the resource; `resourceAttributes` wins. |
| `GIT_SHA` | The release (`service.version`) when no option or `OTEL_RESOURCE_ATTRIBUTES` sets one. |
| `npm_package_version` | The release when nothing above sets one. Set by `npm`/`pnpm run`, not by `node main.js`. |
| `NODE_ENV` | `ui: 'auto'` serves the dashboard only when it is `development` or unset. |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | Base endpoint; `/v1/traces` is appended. Setting it switches export on. |
| `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` | Full traces URL, used as given. Wins over the generic endpoint. |
| `OTEL_EXPORTER_OTLP_HEADERS` | `key=value,key2=value2`, values percent-decoded. |
| `OTEL_EXPORTER_OTLP_TRACES_HEADERS` | Same, for traces; wins over the generic variable key by key. |
| `OTEL_EXPORTER_OTLP_LOGS_ENDPOINT` | Full logs URL, used as given. Only read when `logs.export` is on. |
| `OTEL_EXPORTER_OTLP_LOGS_HEADERS` | Same format, for logs. |
| `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT` | Full metrics URL, used as given, when `export.otlp.endpoint` is not set. Does not switch export on by itself. |
| `OTEL_EXPORTER_OTLP_METRICS_HEADERS` | Same format, for metrics. |
| `OTEL_EXPORTER_OTLP_HEADERS_FILE` | Path to a file holding the value of `OTEL_EXPORTER_OTLP_HEADERS` (a Docker or Kubernetes secret), same format; read once at startup, trimmed. `OTEL_EXPORTER_OTLP_HEADERS` wins when both are set, and `export.otlp.headers` wins over both, key by key. A file that is missing, unreadable or empty logs one error (the path, never the content) and Nestrix exports without those headers; the app starts. |
| `OTEL_EXPORTER_OTLP_TRACES_HEADERS_FILE` | The same, for `OTEL_EXPORTER_OTLP_TRACES_HEADERS`. |
| `OTEL_EXPORTER_OTLP_LOGS_HEADERS_FILE` | The same, for `OTEL_EXPORTER_OTLP_LOGS_HEADERS`. |
| `OTEL_EXPORTER_OTLP_METRICS_HEADERS_FILE` | The same, for `OTEL_EXPORTER_OTLP_METRICS_HEADERS`. |
| `OTEL_EXPORTER_OTLP_COMPRESSION` | `gzip` or `none`, for every signal. Unset: gzip, except to this machine. `none` turns it off. |
| `OTEL_EXPORTER_OTLP_TRACES_COMPRESSION`, `OTEL_EXPORTER_OTLP_LOGS_COMPRESSION`, `OTEL_EXPORTER_OTLP_METRICS_COMPRESSION` | The same, for one signal; wins over the generic one. |
| `OTEL_METRIC_EXPORT_INTERVAL` | Milliseconds between metric exports. Default `60000`; a value that is not a positive integer is ignored. |

An option always wins over the variable of the same meaning. Nestrix reads no other `OTEL_*` variables, but the OTLP exporter it uses reads some on its own: `OTEL_EXPORTER_OTLP_COMPRESSION` takes effect; `OTEL_EXPORTER_OTLP_TIMEOUT` and the certificate and key variables have no effect through Nestrix (use a collector or proxy in front for mutual TLS). When your app owns the SDK, the export variables are your SDK's business.

`OTEL_TRACES_SAMPLER`, `OTEL_TRACES_SAMPLER_ARG`, `OTEL_SDK_DISABLED` and `OTEL_EXPORTER_OTLP_PROTOCOL` are not read: use `sampleRate` (or `NESTRIX_SAMPLE_RATE`) and `enabled` (or `NESTRIX_ENABLED`). Export is OTLP/HTTP with protobuf only.

## Stability

From 1.0, semantic versioning covers the exports of `@nestrix-js/nestjs`, the option names and their defaults, and the environment variables documented here. It does not cover the dashboard's query API (`/_nestrix/api/v1`) or the `@nestrix-js/protocol` types: they are internal to the bundled UI, which ships at the same version as the package. The names of the runtime metrics and the default set of traced classes may change in a minor release.
