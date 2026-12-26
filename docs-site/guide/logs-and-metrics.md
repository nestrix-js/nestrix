# Logs and metrics

This page shows how to put trace ids on your log lines, send logs and metrics over OTLP, and see when exports fail.

## Logs

Nestrix patches nothing in Nest's logger. To put the trace and span id on your log lines, pass `NestrixLogger` (a `ConsoleLogger`) as the application logger:

```ts
const app = await NestFactory.create(AppModule, {
  logger: new NestrixLogger(),
});
```

While a span is active, text lines end with ` trace_id=… span_id=…`. In JSON mode (`new NestrixLogger({ json: true })`) each line gets `trace_id` and `span_id` fields. Outside a span the output is `ConsoleLogger`'s. For pino, winston or `nestjs-pino`, `getTraceIds()` returns `{ traceId, spanId }` of the active span, or `undefined`; use it in a `mixin` or format function.

A failure in correlation or export never changes what the log call prints or throws.

### Logs from your own logger

An app that keeps its own logger (a `ConsoleLogger` subclass with its own redaction, pino, winston) sends its lines through the same path with `emitLog({ level, message, context?, error?, attributes? })`. Nestrix still patches nothing: you call it from your logger's print path. A record goes where a `NestrixLogger` line goes, under the same rules: to `/v1/logs` with the active span's trace and span id when `logs.export` is on, and next to its trace in the dashboard while a recording span is active (`ui.logs`). The message is sent as given (a string as is, an `Error` as its message, anything else as JSON), cut to 8,192 characters; only Nestrix's own startup link leaves without its token. `level` is Nest's (`verbose`, `debug`, `log`, `warn`, `error`, `fatal`; anything else counts as `log`); `error` takes an `Error` or a stack string and is exported as `exception.stacktrace` (never kept in the dashboard); `attributes` are added to the exported record only, after Nestrix's built-in scrub rule: `http.request.header.*` / `http.response.header.*` attributes for `authorization`, `proxy-authorization`, `cookie` and `set-cookie` become `["REDACTED"]`, the listed query keys in `url.query` and `url.full` are `REDACTED`, and `url.full` loses its fragment and any `user:password@` (an attribute that cannot be read is left out; attributes that cannot be cleaned at all drop the record, counted). That is all it redacts: the message and the stack are sent as given, other attributes are not filtered, and the `redact` hook (which is for spans) does not run on log records. `emitLog` prints nothing and never throws. With Nestrix disabled (`enabled: false`, `NESTRIX_ENABLED=false`), or with neither log export nor the dashboard on, it returns after two reads and does not look at the record.

**Redact before you call it.** Nestrix sends exactly the message you pass, so pass the one your logger already redacted. A `ConsoleLogger` subclass masks the message, then hands it to `emitLog` and to `super`:

```ts
import { ConsoleLogger, type LogLevel } from "@nestjs/common";
import { emitLog } from "@nestrix-js/nestjs";

/** Your own logger: masks tokens, prints as usual, and hands each line to Nestrix. */
export class AppLogger extends ConsoleLogger {
  protected override printMessages(
    messages: unknown[],
    context?: string,
    logLevel: LogLevel = "log",
    writeStreamType?: "stdout" | "stderr",
    errorStack?: unknown,
    params?: Record<string, unknown>,
  ): void {
    const safe = messages.map((m) => maskTokens(this.resolveMessage(m)));
    for (const message of safe) {
      // this.redact applies ConsoleLogger's own `redact` option before export.
      emitLog({
        level: logLevel,
        message: this.redact(message),
        context,
        error: errorStack,
      });
    }
    super.printMessages(
      safe,
      context,
      logLevel,
      writeStreamType,
      errorStack,
      params,
    );
  }
}

function maskTokens(message: unknown): unknown {
  return typeof message === "string"
    ? message.replace(/token=\S+/g, "token=[REDACTED]")
    : message;
}
```

Pass it as the app logger, `NestFactory.create(AppModule, { logger: new AppLogger() })`, instead of `NestrixLogger` (using both would send each line twice). For trace ids on the printed lines as well, use `getTraceIds()` in your format.

**pino.** Add a destination next to stdout. pino writes to it synchronously inside the log call, so the request's span is still active, and after its `redact`, so masked fields stay masked:

```ts
import type { LogLevel } from "@nestjs/common";
import pino from "pino";
import { emitLog } from "@nestrix-js/nestjs";

const NEST_LEVEL: Record<number, LogLevel> = {
  10: "verbose",
  20: "debug",
  30: "log",
  40: "warn",
  50: "error",
  60: "fatal",
};

/** A pino destination: it gets each line after pino's `redact`, inside the caller's span. */
const toNestrix = {
  write(line: string): void {
    try {
      const { level, msg, context, err } = JSON.parse(line);
      emitLog({
        level: NEST_LEVEL[level] ?? "log",
        message: msg ?? line,
        context,
        error: err?.stack,
      });
    } catch {
      // Not JSON: not exported.
    }
  },
};

export const logger = pino(
  { redact: ["password", "*.password"] },
  pino.multistream([{ stream: process.stdout }, { stream: toNestrix }]),
);
```

A `multistream` entry without `level` takes `info` and above; set `level` on the entry to send debug lines. Two pino set-ups do not work for this: a `transport` (`pino.transport`, the `transport` option) runs in a worker thread, outside the request's context, so records arrive without trace ids; and `hooks.logMethod` sees the arguments before `redact` runs, so it would export unredacted values.

### Logs next to the trace

With the dashboard on, `NestrixLogger` lines and `emitLog()` records written under a recording span are also kept with their trace and shown beside the waterfall; the standalone server does the same for records sent to its `/v1/logs`. This is context for a trace, not log storage or search. See [Dashboard](/guide/dashboard#logs-next-to-the-trace) for the limits and `ui.logs` to switch it off.

### Exporting logs

Set `logs: { export: true }` to also send every `NestrixLogger` and `emitLog()` record over OTLP/HTTP to `/v1/logs` of the configured endpoint (`OTEL_EXPORTER_OTLP_LOGS_ENDPOINT` is used as given once trace export is on; it does not turn export on by itself). Like metrics, this runs only when Nestrix owns the tracer provider: with a host-owned SDK Nestrix registers no `LoggerProvider` and logs one line saying so. Records carry Nest's level as OpenTelemetry severity, the logger context as `nestrix.log.context`, and the active span's context.

This needs two optional packages. Without them Nestrix logs one line with the command and carries on:

```bash
npm install @opentelemetry/sdk-logs @opentelemetry/exporter-logs-otlp-http
```

If your app already registered a `LoggerProvider`, the records go to it and Nestrix registers nothing. Records logged before the packages finish loading at startup are printed but not exported.

## Metrics

Nestrix records metrics through `@opentelemetry/api`'s metrics API. If your app registers a `MeterProvider` (the OpenTelemetry Node SDK does), it receives them as they are.

- **`http.server.request.duration`**, a histogram in seconds with the bucket boundaries the HTTP semantic conventions advise, for every request, sampled or not. Attributes: `http.request.method`, `url.scheme`, `http.route` (when a handler matched), `http.response.status_code` and `error.type` (on the same rule as the span's error status). Requests under `ignore.paths` and the dashboard path are not counted.
- **Runtime metrics**, read only when a reader collects: `nodejs.eventloop.delay.p50`, `.p99` and `.max`, `v8js.memory.heap.used` and `v8js.memory.heap.space.size` (per `v8js.heap.space.name`), `process.memory.usage` (RSS) and `process.cpu.time` (per `cpu.mode`). Names follow `@opentelemetry/semantic-conventions` 1.45.0, where they are still experimental and may be renamed.
- **`pg` pool metrics** while the `pg` integration is on: `db.client.connection.wait_time` (seconds), `db.client.connection.count` (`db.client.connection.state` `idle` or `used`) and `db.client.connection.pending_requests`, per `db.client.connection.pool.name` (`host:port/database`). See [the `pg` pool wait](/guide/levels#level-3-database-and-cache).

With no `MeterProvider` registered and no export, nothing is recorded and the event-loop monitor does not run.

### Exporting metrics

When Nestrix owns the tracer provider and exports traces, it also exports metrics over OTLP/HTTP to `/v1/metrics` of the same endpoint (or `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT`), every 60 seconds (`OTEL_METRIC_EXPORT_INTERVAL`), with the same headers and timeout. This needs two optional packages:

```bash
pnpm add @opentelemetry/sdk-metrics@^3.1.1 @opentelemetry/exporter-metrics-otlp-http@^0.301.1
```

Without them Nestrix logs one line with that command and metrics stay API-only. Nestrix registers its own `MeterProvider` only when none is registered, never replaces yours, and flushes it on `app.close()` within the same 5-second bound as spans.

```ts
NestrixModule.forRoot({
  export: { otlp: { endpoint: "http://otel-collector:4318" } },
  metrics: { runtime: true }, // the default; `false` records no metrics at all
});
```

Options: `metrics: false`, `metrics.runtime` and `metrics.export`; see the [reference](/reference/configuration#metrics).

### Charts in the standalone server

The [standalone server](/guide/standalone-server) can keep Nestrix's runtime metrics and chart them, without a Collector. Start it with `NESTRIX_METRICS=on` and point the app's export endpoint at it, as for traces. The dashboard then has a **Metrics** page: CPU, memory (RSS), heap, event-loop delay and request duration over the same time windows as the other pages, narrowed by service, environment and instance, with the aggregation across replicas (sum, average, busiest or quietest instance) or one line per instance. A click or a drag on a chart opens the requests from those minutes, and a trace page links to the metrics around it. Missing minutes show as gaps and a metric with no data says so.

What the server accepts and keeps, so you can decide before turning it on:

- **Metric types:** Gauge, monotonic Sum (cumulative or delta), non-monotonic cumulative Sum (stored as a level) and explicit-bucket Histogram, for Nestrix's own runtime metrics and `http.server.request.duration` only. Other names, exponential histograms and summaries are counted and discarded; the export still succeeds, so exporters do not retry.
- **Retention:** one point per series and minute, kept for `NESTRIX_RETENTION_DAYS` like the traces.
- **Cardinality limits:** at most 2,000 active series per service and 20,000 in all (`NESTRIX_METRICS_MAX_SERIES_PER_SERVICE`, `NESTRIX_METRICS_MAX_SERIES`). Further points are dropped and counted, and the Metrics page shows the count.
- **Backpressure:** at most 50,000 points are written at once; beyond that the export gets `503` with `Retry-After` and retries, as for spans.

It is off by default, so a tracing-only install changes nothing.

**Your application's own metrics.** `NESTRIX_METRICS=all` keeps, beside the runtime catalog, the metrics your services record on the OpenTelemetry API (`orders.created`, `queue.depth`, `db.client.connection.wait_time`): any name, as a Gauge, a Sum or an explicit-bucket Histogram, with the unit it declares. Nothing changes in the app: what its meter provider already exports to the server is kept. They are listed on the Metrics page after the runtime charts, with a search when there are many; a counter is drawn as a rate per second, a gauge as its level and a histogram as p50, p95 and p99, and a chart can be split by one of the metric's attributes. The limits:

- **Attributes:** at most 16 per point (the first 16 keys in sorted order), keys up to 128 characters, string, bool or number values cut to 256 characters; other attributes are dropped and counted.
- **Names:** at most 200 application metric names per service (`NESTRIX_METRICS_MAX_NAMES_PER_SERVICE`), names up to 255 characters, units up to 63; the series caps above count every attribute set as a series.
- **Not included:** exponential histograms and summaries (counted and discarded), alerts on metrics.

`NESTRIX_METRICS=on` keeps only the runtime catalog, as before. Neither mode is a full metrics backend: no query language, no recording rules, no alerting on these series. The [server README](https://github.com/nestrix-js/nestrix/blob/main/apps/server/README.md#historical-metrics-optional) has the details, and `examples/standalone` runs it with Docker Compose.

An endpoint that answers 404, 405 or 501 on its metrics URL does not accept metrics (the [standalone server](/guide/standalone-server) ingests traces and logs only unless started with `NESTRIX_METRICS=on`, and Jaeger never takes metrics). Nestrix then logs one line and stops exporting metrics until the app restarts; traces and logs carry on.

## Export health

When Nestrix owns the pipeline, it tells you when telemetry is not getting through. Requests are never slowed or failed by it.

- **Log lines**, through Nest's `Logger` (context `Nestrix`): one warning when exports of a signal start failing, with the reason (`unreachable`, `unauthorized` for 401/403, `rate_limited` for 429, `server_error` for 5xx, `timeout`, `not_supported` for 404/405/501, `other`), one more if the reason changes during the same outage, and one line when exports work again. Never one per batch. The warning comes when the first export after the outage gives up on its retries: for spans within `export.queue.scheduledDelayMillis` plus `export.otlp.timeoutMillis` (5 s + 10 s by default).
  A queue that overflows while exports succeed gets one warning too, and one line with the count at the first export after a minute without a drop.
- **`getExportStatus()`**, exported from `@nestrix-js/nestjs`: a frozen snapshot per signal (`traces`, `logs`, `metrics`) with `state` (`inactive`, `pending`, `ok`, `failing`, `stopped`), `lastSuccessAt`, `lastFailureAt`, `lastFailure` (`{ reason, httpStatus }`), `consecutiveFailures`, `failures` by reason, `dropped` (spans or log records dropped before export) and `dropping` (the full queue dropped some within the last minute, also while `state` is `ok`), and `degraded` (a signal is `failing`, `stopped` or `dropping`). No I/O; never throws.
- **Two observable counters** on the registered `MeterProvider` (Nestrix's or yours): `nestrix.export.failures` (`signal`, `reason`) and `nestrix.export.dropped` (`signal`). A failing metric export reports its own failures in the next export that succeeds, and causes no extra export.

With Nestrix disabled, export off, or your own OpenTelemetry SDK owning the signal, every signal is `inactive`, no counter is added and nothing is logged: Nestrix does not read a host's exporters.

- **`export.onFailure`**: a synchronous callback, called once per failed export (after the exporter's retries, so exactly as often as `failures` goes up) with a frozen `{ signal, reason, httpStatus, error? }`. Use it to count failed exports in a metrics registry of your own (`prom-client`) without polling. A throw or a rejected promise is counted and logged once; the export and the app carry on. Never called when your own SDK owns the signal.

### Sizing the export queue

Spans leave in batches of `export.queue.maxExportBatchSize` (512), up to four at a time while exports succeed, so at most four batches per round trip: about 6,800 spans a second at 300 ms, 40,000 at 50 ms. What comes faster waits in a queue of `export.queue.maxQueueSize` (2,048), and what does not fit is dropped. Compare that with requests per second × spans per request, where each method is a span. A trace that loses spans says so on its page, unless none of its spans was sent after the loss.

- **Higher all the time:** raise `maxExportBatchSize`, which raises the rate, and `maxQueueSize` to at least four times it. Or record less, with `sampleRate`, `methods.minDurationMs` or `methods.exclude`.
- **Higher only in bursts:** raise `maxQueueSize` alone, to the difference × the length of the burst in seconds, plus one batch. Queued spans are held in memory.
- **The endpoint is far away, or must not lose anything while it is down:** put an OpenTelemetry Collector next to the app. It is close, so it answers fast, and it can keep a queue on disk ([how](/guide/production#a-collector-next-to-the-app)).

After an export fails, one batch is sent at a time until one succeeds, so an outage costs the app a bounded amount of memory: the queue and the batches already on the network. Log records are sent the same way, with the same default sizes; `export.queue` does not change theirs.

### In a readiness check: degraded, not down

Report telemetry as a detail of your health endpoint. Do not fail readiness or liveness on it: an observability outage must not make Kubernetes restart your pods or take them out of the load balancer.

```ts
import { Controller, Get } from "@nestjs/common";
import { getExportStatus } from "@nestrix-js/nestjs";

@Controller("health")
export class HealthController {
  @Get("ready")
  ready() {
    const telemetry = getExportStatus();
    return {
      status: "ok", // decided by your own checks (database, queues)
      telemetry: telemetry.degraded ? "degraded" : "ok",
      traces: telemetry.traces.state,
      lastTraceFailure: telemetry.traces.lastFailure,
    };
  }
}
```

With `@nestjs/terminus`, return the same as the details of an indicator that is always `up`. To alert, use the counters, for example `increase(nestrix_export_failures_total[10m]) > 0` with a Prometheus bridge.
