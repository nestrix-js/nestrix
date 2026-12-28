# `@nestrix-js/nestjs` reference

Every option, and how each part of Nestrix behaves. New here? Start with the [README](README.md).

## Contents

- [Install](#install)
- [Quick start](#quick-start)
- [Dashboard](#dashboard)
- [Options](#options)
- [Environment variables](#environment-variables)
- [What is traced](#what-is-traced)
- [Method spans (level 2)](#method-spans-level-2)
- [Database and cache spans (level 3)](#database-and-cache-spans-level-3)
- [Background jobs (BullMQ)](#background-jobs-bullmq)
- [Large traces: `maxSpansPerTrace`](#large-traces-maxspanspertrace)
- [Microservices](#microservices)
- [Releases and users](#releases-and-users)
- [Tenants, request ids and other attributes](#tenants-request-ids-and-other-attributes)
- [Metrics](#metrics)
- [Custom spans](#custom-spans)
- [Errors: occurrences, expected exceptions, `recordError`](#errors-occurrences-expected-exceptions-recorderror)
- [Mail and other outgoing channels](#mail-and-other-outgoing-channels)
- [Testing your app](#testing-your-app)
- [Logs](#logs)
- [Privacy](#privacy)
- [Stability](#stability)
- [Shutdown and flushing](#shutdown-and-flushing)
- [Export health: `getExportStatus()`](#export-health-getexportstatus)
- [Supported versions](#supported-versions)
- [OpenTelemetry SDK 3 only](#opentelemetry-sdk-3-only)
- [Using it next to other tools](#using-it-next-to-other-tools)
- [CommonJS apps](#commonjs-apps)
- [Install size and startup cost](#install-size-and-startup-cost)

## Install

```bash
pnpm add @nestrix-js/nestjs @opentelemetry/api@~1.10.0
```

`@opentelemetry/api` is a peer dependency, so your app and Nestrix share one copy. Nestrix needs NestJS 12, `reflect-metadata` and `rxjs`, which a Nest app already has. `@nestjs/microservices` and `pg` are optional peers: Nestrix traces microservice messages when the first is installed and `pg` queries when the second is.

The dashboard is a separate, optional package, installed at the same version as `@nestrix-js/nestjs`; see [Dashboard](#dashboard).

```bash
pnpm add @nestrix-js/ui
```

The package is ESM-only. A CommonJS Nest 12 app loads it with `require()`; see [CommonJS apps](#commonjs-apps).

## Quick start

Register the module once, in your root module. It is global: every other module gets it without importing it.

<!-- sample: for-root -->

```ts
import { Module } from "@nestjs/common";
import { NestrixModule } from "@nestrix-js/nestjs";

@Module({
  imports: [
    // Import NestrixModule before modules that register global interceptors.
    NestrixModule.forRoot({ serviceName: "my-api" }),
  ],
})
export class AppModule {}
```

Import `NestrixModule` before other modules that register a global interceptor (`APP_INTERCEPTOR`). Nest runs global interceptors in module order, and an interceptor that runs before Nestrix's can throw an error that Nestrix never sees: the request's span then has no route name for a 404 and no exception event.

With no configuration Nestrix creates spans and keeps them in memory, but **exports nothing**: OTLP export is on only when an endpoint is set, by option or by environment. At startup Nestrix logs one line saying so. To export, set an endpoint:

```bash
OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318 node dist/main.js
```

`/v1/traces` is appended to the endpoint. Spans leave the process in batches, in the background, through a bounded queue; nothing in a request waits on the collector. When the queue is full new spans are dropped and counted.

### `forRootAsync`

Use `forRootAsync` when options come from another provider. `useFactory` may be async and receives what `inject` lists, in order.

<!-- sample: for-root-async -->

```ts
import { Injectable, Module } from "@nestjs/common";
import { NestrixModule } from "@nestrix-js/nestjs";

@Injectable()
class Settings {
  readonly otlpEndpoint = process.env.COLLECTOR_URL;
}

@Module({ providers: [Settings], exports: [Settings] })
class SettingsModule {}

@Module({
  imports: [
    NestrixModule.forRootAsync({
      imports: [SettingsModule],
      inject: [Settings],
      useFactory: (settings: Settings) => ({
        serviceName: "my-api",
        export: { otlp: { endpoint: settings.otlpEndpoint } },
      }),
    }),
  ],
})
export class AppModule {}
```

With `forRootAsync`, an `enabled: false` returned from the factory disables Nestrix, but the module's providers are still registered and are inert (they record, export and serve nothing, and the OpenTelemetry SDK, the exporters and the dashboard code are never loaded). With `forRoot`, `enabled: false` registers nothing at all. If you also pass `NestrixInstrument`, see [When Nestrix is switched off](#method-spans-level-2) for switching method wrappers from configuration with `nestrixInstrumentIf`.

### A host that already runs an OpenTelemetry SDK

If your app registers its own tracer provider before Nestrix starts (that is, before `NestFactory.create` constructs the module), Nestrix does not create an SDK. Its spans go through your provider and your exporters. In that case `serviceName`, `resourceAttributes`, `OTEL_RESOURCE_ATTRIBUTES`, `sampleRate`, every `export.*` option (except [`export.profiler`](#remote-profiling-from-the-standalone-server), which still checks in with `export.otlp`'s endpoint and headers) and, for what your exporters send, `redact` are ignored (the resource, sampler, exporters and redaction are your SDK's; see [Privacy](#privacy)), and Nestrix logs one line saying so. `ignore`, `http`, `ui` and `store` still apply, and so does `redact` for the copy of each span the dashboard keeps. `maxSpansPerTrace` applies to Nestrix's own spans only ([Large traces](#large-traces-maxspanspertrace)). To see your spans in the dashboard, add `nestrixSpanProcessor()` to your provider ([below](#a-host-that-owns-its-sdk)). Your SDK must be OpenTelemetry JS SDK 3.

**One rule for every signal.** Nestrix exports a signal itself only when it owns the trace provider and trace export is on (an endpoint resolves and `export.otlp` is not `false`). That holds for traces, for metrics and for logs. With a host-owned SDK, Nestrix never starts a `MeterProvider` or a `LoggerProvider` of its own: metrics are recorded through `@opentelemetry/api`, so your `MeterProvider` receives them, and with `logs.export: true` Nestrix logs one line saying it registers no `LoggerProvider`. A logs or metrics endpoint variable alone (`OTEL_EXPORTER_OTLP_LOGS_ENDPOINT`, `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT`) never turns export on.

**Several Nestrix apps in one process** (an e2e suite, for example) share what the first one set up: its `export`, `sampleRate`, `sampling`, resource and `redact` settings, and the outbound `ignore.outgoing` and `http` settings. Later apps' values for those are ignored; Nestrix logs one line when that happens.

Nestrix registers its OpenTelemetry globals during `NestFactory.create`, never at import time or when `forRoot()` runs. If you start your SDK in the body of `main.ts` after importing `AppModule`, start it before `NestFactory.create`.

### Several services or replicas: use the standalone server

The embedded dashboard shows one process. For several services, or several replicas of one service, run the standalone server (`ghcr.io/nestrix-js/nestrix-server`) and set only `OTEL_EXPORTER_OTLP_ENDPOINT` on each service. Nestrix adds a random `service.instance.id` resource attribute per process (override it with `resourceAttributes` or `OTEL_RESOURCE_ATTRIBUTES`) so replicas stay distinguishable. See `examples/standalone` in the repository.

## Dashboard

With `@nestrix-js/ui` installed, `NestrixModule` serves a dashboard from inside your app, at `/_nestrix` by default: recent requests, one request's spans as a waterfall with its [log lines](#logs-next-to-the-trace), error groups, per-route statistics and latency histograms, a [classes view and an app map](#classes-view-and-app-map), dependencies, slow queries, the process [runtime](#runtime-view), and an on-demand CPU [profiler](#profiler); [every view is listed below](#the-views). Apart from starting a profiler capture it is read-only. It polls for new data every two seconds. It works on Express, Fastify and `@nestjs/platform-node`. It shows only what this process has seen since it started; nothing is written to disk and nothing is sent anywhere.

```bash
pnpm add @nestrix-js/ui
```

`@nestrix-js/ui` is an optional peer dependency. Install it at the same version as `@nestrix-js/nestjs`. Without it the dashboard is off and Nestrix logs one line with the install command; the app starts normally. An app with no HTTP adapter (`createMicroservice`, `createApplicationContext`) has no dashboard, and says nothing about it.

The dashboard is closed unless something positive opens it. There are two ways to open it: `ui: 'auto'` for development, and `ui: { enabled: true, auth }` for everything else.

### Development: `ui: 'auto'`

`ui` defaults to `'auto'`, so installing the package is enough. In this mode the dashboard is served only while all of these hold:

- `NODE_ENV` is `development` or unset. Any other value, an empty string included, turns it off for the whole run, and Nestrix logs one line that says so.
- The request's socket peer is loopback (`127.0.0.0/8`, `::1`, `::ffff:127.x.y.z`), its `Host` header names a loopback host (`localhost`, `127.x.y.z` or `[::1]`, with or without a port), and none of `Forwarded`, `X-Forwarded-For`, `X-Forwarded-Host`, `X-Forwarded-Proto`, `X-Real-IP` and `Via` is present. Nestrix reads these from the raw socket and raw headers, never from `req.ip` or `req.hostname`, which follow client-supplied headers when your app trusts proxies.
- The request carries the startup token cookie (below).

A request that fails any other check gets a bare `404` with an empty body. The one exception is a loopback request without the cookie, which gets a `403` page telling you to open the link from the log.

**The startup token.** When the app starts listening, Nestrix logs one line:

```text
Nestrix dashboard: http://localhost:3000/_nestrix/auth?token=<43 characters>
```

Open that link in your browser. Nestrix checks the token, sets a session cookie and redirects to `/_nestrix/`, so the token does not stay in the address bar. The cookie is `HttpOnly`, `SameSite=Strict`, scoped to the dashboard path, and named `nestrix_session_<port>` after the port the app listens on, so two apps on `localhost` with different ports do not overwrite each other's cookie. Each start creates a new token: after a restart, open the new link. If the app never calls `listen()`, the line says the link needs a listening server. The link is accepted only from loopback requests.

**Why it exists.** The loopback checks cannot tell a browser on your machine from a reverse proxy on the same host. nginx's usual `proxy_pass http://127.0.0.1:3000` adds no forwarding header and rewrites `Host`, so every request through it looks local; with `NODE_ENV` unset, that would put the dashboard on the internet. The proxy's visitors do not have the token, so with it the dashboard stays closed (the proxy case was run against a real proxy in the phase 0 spike, and a test covers it). Set `NODE_ENV` in deployed environments anyway.

**Opting out.** `ui: { startupToken: false }` drops the token check and the log link. The consequence: the same-host reverse proxy above is open again whenever `NODE_ENV` is unset. Use it only when the app is never behind a proxy on its own host, or when `NODE_ENV` is always set.

### Production: `ui: { enabled: true, auth }`

<!-- sample: dashboard-token -->

```ts
import { Module } from "@nestjs/common";
import { NestrixModule } from "@nestrix-js/nestjs";

@Module({
  imports: [
    NestrixModule.forRoot({
      ui: {
        // Required to serve the dashboard outside development. At least 32 characters.
        enabled: true,
        auth: { token: process.env.NESTRIX_UI_TOKEN ?? "" },
        // Default "/_nestrix". Outside the global prefix and versioning.
        path: "/_nestrix",
      },
    }),
  ],
})
export class AppModule {}
```

With `enabled: true` the dashboard is served in any environment to requests that pass `auth`, and to nobody else. There is no loopback or `NODE_ENV` check. `enabled: true` without `auth` leaves the dashboard off, logs an error and starts the app. So does any invalid `ui` value (a path with a forbidden character, a token under 32 characters, both `token` and `authorize`): unlike the other options, `ui` never throws at startup.

**`auth: { token }`.** At least 32 characters; `openssl rand -hex 32` makes a good one (a base64 token can contain `+`, which breaks the login link unless you write it as `%2B`). It is compared in constant time.

- Tools send `Authorization: Bearer <token>` on each request.
- Browsers open `https://your-host/_nestrix/auth?token=<token>` once. Nestrix sets a session cookie (`nestrix_auth_<port>`, `HttpOnly`, `SameSite=Strict`, `Secure` unless the request came from loopback) and redirects to the dashboard. **That link puts the token in the URL, so it lands in the access logs of every proxy and load balancer it passes through and in the browser's history.** Prefer the `Authorization` header for tools, open the link only over a connection whose logs you control, and rotate the token if it leaked. The cookie value is salted per process, so it stops working after a restart.

**`auth: { authorize(request) }`.**

<!-- sample: dashboard-authorize -->

```ts
import type { IncomingHttpHeaders } from "node:http";
import { Module } from "@nestjs/common";
import { NestrixModule } from "@nestrix-js/nestjs";

// Your own check, for example a verified session or an identity-aware proxy's signed header.
declare function isOperator(
  authorization: string | undefined,
): Promise<boolean>;

@Module({
  imports: [
    NestrixModule.forRoot({
      ui: {
        enabled: true,
        auth: {
          // `request` is the raw adapter request (Express `req`, Fastify `request`,
          // platform-node's request). No Nest guard has run, so `request.user` is not set.
          authorize: async (request: { headers: IncomingHttpHeaders }) =>
            isOperator(request.headers.authorization),
        },
      },
    }),
  ],
})
export class AppModule {}
```

`authorize` is called for every dashboard request and may be async. It receives the raw, adapter-specific request **before any Nest guard, pipe or interceptor has run**, so `request.user`, which a Passport guard sets, is not populated: read the headers or cookies yourself and verify them. Only `true` allows. A throw, a rejection, any other value, or no answer within 10 seconds denies. It is not called for requests rejected by the cheaper checks (`Sec-Fetch-Site: cross-site`).

With `enabled: 'auto'` (or no `enabled`) and an `auth`, both apply: the local-only rules, the startup token and `auth`.

Every mode that serves the dashboard also rejects requests with `Sec-Fetch-Site: cross-site`. A denied request always gets the bare `404`: the default path is well known, so this hides detail, not existence.

### Path, global prefix and host layers

`ui.path` defaults to `/_nestrix`. It must start with `/`; one trailing `/` is removed; only `A-Z a-z 0-9 . _ ~ / -` are allowed; it cannot be `/` or contain an empty, `.` or `..` segment. An invalid path leaves the dashboard off with an error in the log.

Nestrix registers the dashboard's routes with the HTTP adapter's own `get` during `onModuleInit`. So they sit **outside the global prefix and URI versioning** (`setGlobalPrefix('api')` does not move them) and outside guards, pipes and interceptors. Host middleware, `helmet`, `compression`, `enableCors()` and `app.useSecurityHeaders()` still apply to them. The dashboard sets its own `Content-Security-Policy` and its other security headers on every response except the bare 404 of a denied request, replacing the host's values, and it removes any `Access-Control-*` header a host layer added, on every response.

Requests under the dashboard path get no span and no route statistic, so the dashboard polling itself does not fill the store. The path is matched case-insensitively for this. The dashboard reads a JSON API under `<path>/api/v1`; every route is `GET`, except starting a profiler capture.

### A host that owns its SDK

If your app registers its own OpenTelemetry provider before Nestrix starts, Nestrix cannot add a processor to it. Add `nestrixSpanProcessor()` to the provider's `spanProcessors` yourself:

<!-- sample: dashboard-host-sdk -->

```ts
import { trace } from "@opentelemetry/api";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { BatchSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";
import { nestrixSpanProcessor } from "@nestrix-js/nestjs";

// Your own SDK setup, started before NestFactory.create.
trace.setGlobalTracerProvider(
  new TracerProvider({
    spanProcessors: [
      new BatchSpanProcessor({ exporter: new OTLPTraceExporter() }),
      // Feeds the dashboard's store. It stores nothing while the dashboard is off.
      nestrixSpanProcessor(),
    ],
  }),
);
```

If you have not added it, Nestrix logs one line at startup saying so, and until the first span reaches the store the dashboard shows the same warning. The processor sees every recording span in your provider, other instrumentations' included. It never throws, and its `forceFlush` and `shutdown` never reject. It stores nothing while no Nestrix app with the dashboard on is running in the process. Route statistics do not need it: they are counted in Nestrix's request hook. Your SDK must be OpenTelemetry JS SDK 3.

### Sampling and route statistics

Per-route statistics (the Routes view) count **every request**, whatever the sample rate and whether Nestrix or your own SDK does the sampling. They are counted when the response closes, before the sampling decision matters. Requests excluded by `ignore.paths` and requests to the dashboard itself are not counted.

- A statistic is keyed by `METHOD route-template`, for example `GET /users/:id`. A request no route matched is `METHOD (unmatched)`.
- Each key keeps one-minute buckets for the last 60 minutes: request count, error count, and a duration histogram that gives p50, p95 and p99 (30 log-spaced buckets from 1 ms to 60 s, so a percentile is accurate to a bucket, not exact).
- At most 500 keys are tracked; further routes are counted together under `* (other)` (method `*`, route `(other)`).

The request list and the error list come from stored spans, so they **are sampled**. The dashboard says so when `sampleRate` is below 1, and says they may be when your SDK owns the sampler. At `sampleRate: 0.1`, the Routes view shows every request and the list shows about one in ten of the successful ones, and every failed one (`sampling.keepErrors`).

**What is an error.** A span is an error when its status code is `error`. For a server span that means a 5xx response, or a handler exception that maps to 5xx. A thrown `NotFoundException` (404) or any other expected exception keeps its exception event in the trace detail, marked expected, but counts as no error in route statistics, the error list, the error groups or the error filter. The error list holds error occurrences: stored spans with error status, client spans and your own spans included, with one thrown error counted once per trace, on the deepest span that recorded it. See [Errors](#errors-occurrences-expected-exceptions-recorderror).

### The views

The menu on the left lists these pages; it folds to icons. Each says whether its numbers are counted before sampling or built from the stored, sampled traces.

| Page | What it shows | Numbers |
|---|---|---|
| Overview (home) | What to fix, in plain words and most urgent first: routes that fail, what got slower or fails more than in the window before, a query repeated in one request, routes whose typical request is over the Apdex target (300 ms). Each item has a button to the place to look; with none it says "Nothing needs fixing". Then requests and failures over time, response time (typical is p50, slowest 5% is p95) with release markers, and the slowest routes with where their time goes. The rules are in `docs/backlog/phase-16.md`. | Requests, failures and response times counted before sampling; errors, repeated queries and where the time goes from sampled traces |
| Requests | Recent traces, newest first: the result in words with its code, where the time went as a coloured bar, and how long it took. Search and **Failed only** are above the list; **More filters** opens the rest (status, error, route, release, user, attribute, duration, type: HTTP, job, scheduled, errors: any span failed), the filter sets saved by name in the browser, and the timeline chart (drag to narrow the range). A trace whose request succeeded while a span inside failed (a job, a handled error) is marked "errors inside". | Stored, sampled |
| Trace (click a row) | What is wrong first, when something is: the span that failed first, and the query that ran several times. Then the span waterfall, time by span kind and by class, a critical-path toggle (highlights the spans on the critical path), exception events and the [log lines](#logs-next-to-the-trace) written during the request. | Stored, sampled |
| Errors | **Grouped** (the default): errors grouped by type, message and route, with counts, first and last seen and a sparkline; **All**: the flat list of error occurrences (one per thrown error per trace; expected exceptions left out). | Stored, sampled |
| Routes | Per-route requests, error rate and p50/p95/p99 over 15 or 60 minutes; selecting a route shows its latency histogram, and clicking a bar opens the request list for that latency range. **Compare** sets the last window against the one before it, or two releases, sorted by change. | Counted before sampling, except the release comparison and the histogram links into the list (stored traces) |
| Route detail (from a route, an Overview item or a trace) | Why one route changed, window against window or release against release: a "What changed" summary with ranked findings (new or N+1 statements, slower statements, dependencies or methods, new errors, and what got faster), time per request by kind, statements, methods, dependencies, errors, slowest traces. Each finding links to the filtered Queries, Dependencies, Classes or Errors page. | KPI tiles and histogram counted before sampling; everything else from sampled traces (up to 2,000 per side) |
| [Classes](#classes-view-and-app-map) | Calls, errors, total and own time per class and method. | Calls, errors, total time counted before sampling; own time sampled |
| [Map](#classes-view-and-app-map) | The app and what it called. | Stored, sampled |
| Queries | The slowest and most frequent database statements across stored traces (statement text without bind values), with the number of traces where a statement ran three or more times (a likely N+1) and links to example traces. | Stored, sampled |
| Dependencies | One row per host, database or Redis the app called: calls, p95, errors and a trend line, with links to example traces. | Stored, sampled |
| [Runtime](#runtime-view) | Event loop delay, heap, RSS and CPU. | Sampled every 10 s from the process |
| [Profiler](#profiler) | An on-demand CPU profile. | Not applicable |

Settings and SLOs exist only in the [standalone server](../../apps/server/README.md); in an embedded dashboard they are not shown, and the Profiler and Runtime tabs are shown only when the app offers them (`meta.profiler.available`, `meta.runtime.available`).

### Runtime view

While the dashboard is on, a timer (every 10 seconds, `unref`'d, stopped at shutdown) records event loop delay (p50, p99 and max, from `perf_hooks.monitorEventLoopDelay`), heap used and total, RSS, and CPU use, and keeps the last 60 minutes. It reads `process` directly, so it needs no MeterProvider and does nothing per request. Nothing is recorded while the dashboard is off, and the standalone server has no runtime view (it cannot see your processes; export the [metrics](#metrics) to a backend instead).

### Classes view and app map

Both depend on other parts of Nestrix and say so when their data is missing.

**Classes.** One row per class (controller, service, repository, processor, and guards and the like when `methods.enhancers` is on), expandable to its methods: calls, errors, average time, total time and **own time** (time not spent in the method's children), over the last 15 or 60 minutes. Calls, errors and total time are counted for every call **before sampling**, like the Routes view, so they are right at any `sampleRate`. Own time is estimated from the sampled spans in the store, and the view says so. The view says so, with the line to add to `main.ts`, until [method spans](#method-spans-level-2) are on; when spans are on but the chosen window holds no method call, it says there is no data in that range rather than that spans are off. A method called outside a trace is counted here although it gets no span.

**Map.** The app in the centre and what it called: databases (by system, host and database name), Redis as a cache, HTTP hosts and message queues, each with calls, errors, p50 and p95 over the last 15 or 60 minutes. It is built from the **sampled** traces in the store, so its counts are proportional to `sampleRate` (the dashboard says so). It shows at most 200 targets; the rest are folded into one `other` node.

### Profiler

The **Profiler** tab takes an on-demand CPU profile of the running process: pick a duration (10 seconds to 2 minutes; the API accepts 1 to 120 seconds, default 30), start, and when it ends you get a flame graph, the top functions by self time and a `.cpuprofile` download that Chrome DevTools and speedscope open. Nothing runs between captures, and nothing is loaded until the first one. One capture runs at a time per process (a second start gets `409`), a start within 10 seconds of the previous capture's end gets `429` with a `Retry-After` header (the dashboard shows "available again in N s"), and the last three are kept in memory until the app restarts. A running capture is discarded when the app closes.

It is offered only where the dashboard is authenticated: `ui: { enabled: true, auth }`, or `'auto'` with the startup token (the default) or `auth`. `'auto'` with `startupToken: false` and no `auth` has no profiler. `ui.profiler: false` removes it everywhere; its routes are then not registered.

What to expect:

- **Starting a capture pauses the app** while V8 records the code it has compiled: about 10 ms per MB of compiled code, 40 to 50 ms in a small Nest app, a few hundred milliseconds in a large one. Requests arriving meanwhile wait. The dashboard shows the pause the last capture measured before you start another. Stopping takes a few milliseconds. During a capture, throughput showed no difference that our benchmark could resolve (under about 5%).
- **JavaScript on the main thread only.** Worker threads are not included, and lines are those of the JavaScript that ran: source maps are not applied.
- **Inlined functions can appear under their caller,** more often after the first capture in a process. This is how V8's profiler works.
- A 30-second capture is about 0.3 MB and a 2-minute one about 1 MB, more in an app with many distinct call stacks.

#### Remote profiling from the standalone server

With `export: { profiler: true, otlp: { endpoint, headers } }` pointing at the [standalone server](../../apps/server/README.md), each instance checks in every 15 seconds (`POST <endpoint>/v1/nestrix/check-in`, with the export headers, so the ingest key) with its `service.name`, `service.instance.id`, `service.version`, host name, pid and Node.js version. An admin picks an instance in the server's Profiler and starts a capture; the instance receives the order at its next check-in, runs it with this same profiler (same limits, one capture per process, the 10-second cool-down) and uploads the `.cpuprofile` itself, gzipped. If it cannot start (another capture is running, the cool-down), it tells the server why. The server never connects to your instances, so this works behind load balancers and NAT. It does not need the embedded dashboard, and it works with your own OpenTelemetry SDK (the instance id is then Nestrix's own, not your resource's). A remote capture also appears in this process's embedded Profiler tab when that is on.

- **Off by default.** Nobody can pause an instance's main thread from outside unless the app turns this on.
- **First check-in a few seconds after the app starts,** then every 15 seconds with some jitter; the timers do not keep the process alive, and `app.close()` stops polling, aborts a request in flight and discards a running capture.
- **An endpoint that is not a Nestrix server** (an OpenTelemetry Collector, Jaeger) answers `404`: one log line, and polling stops until the app restarts. A refused key (`401`, `403`) is retried every 5 minutes; network errors and server errors back off from 15 seconds to 5 minutes. Each change of state is logged once, not each attempt. Redirects are not followed, so the headers never go to another URL.
- **Its requests are not traced.** They run with OpenTelemetry's suppress-tracing flag, as the SDK's own exports do, so they create no spans, carry no `traceparent` and do not appear in the dashboard.
- **Each check-in carries a few runtime figures,** which the server's Profiler shows per instance to help pick which one to capture: CPU used since the previous check-in (percent of one core), heap used and RSS, read at that moment (two calls to `process`, about 2 microseconds). The event-loop delay p99 is sent only when this process also runs the embedded dashboard, taken from the [Runtime view](#runtime-view)'s latest sample. Without the dashboard it is left out, because measuring it needs an event-loop histogram that wakes the process about 50 times a second, which is not worth it for a check-in every 15 s. Nothing else is measured for the check-in, and no timer is added. If a figure cannot be read it is left out and the check-in goes ahead.

Starting a capture is the dashboard's only request that changes anything, so besides dashboard access it needs a same-origin request from the dashboard page itself: `Sec-Fetch-Site: same-origin`, an `Origin` equal to the server's own origin, a JSON body with `Content-Type: application/json` and a `Content-Length` of at most 1 KB. Browsers send all of this; another site cannot. **Starting a capture needs HTTPS or localhost:** browsers send `Sec-Fetch-Site` only to HTTPS and localhost origins, so over plain HTTP to another host every start is refused with `403` even though the dashboard shows the button (the dashboard then says so). Open the dashboard over HTTPS, or through `localhost` or an SSH tunnel. Behind a reverse proxy, the proxy must pass the original `Host` header (nginx: `proxy_set_header Host $host;`), or the `Origin` check refuses the start. Reading profiles and downloading them follow the same rules as the rest of the dashboard.

### Letting an AI assistant read the dashboard

`@nestrix-js/mcp` is an MCP server that lets Claude Code, Claude Desktop, Cursor and other assistants query this dashboard's API (traces, errors, statistics) and start a profiler capture. It needs `ui: { enabled: true, auth: { token } }`: the `'auto'` startup token is a browser cookie flow a tool cannot use. Against the standalone server it uses a read-only [API token](../../apps/server/README.md#api-tokens). See the [package README](../mcp/README.md).

### When something else answers first (shadowing)

A host route can answer a request under the dashboard path before Nestrix's route sees it: a catch-all route on Express, or `@nestjs/serve-static`'s fallback on Express and platform-node. Nest has no public route table, so Nestrix detects it passively: the first time a `GET` or `HEAD` under the dashboard path is answered, with a status other than 404, without a dashboard handler having run, it logs one line per process.

- With status 401, 403 or 429: `Nestrix dashboard: a request under /_nestrix was answered by host middleware before the dashboard (status 401). ...`. Your auth gate or rate limiter applies to the dashboard too; let requests under that path through.
- Otherwise: `Nestrix dashboard: /_nestrix is shadowed by a host route (a catch-all, or @nestjs/serve-static's fallback): ...`. Fix it in one of these ways. Exclude the dashboard path from that route (for `@nestjs/serve-static`, its `exclude` option, which is what the log line suggests), or set `ui.path` to another path. If the catch-all is a controller route, a global prefix keeps it off the dashboard path, because the dashboard sits outside the prefix. For `@nestjs/serve-static`, the phase 0 spike found it shadows the dashboard when its module initialises first, which followed import order there; importing it after `NestrixModule` may help (not re-tested for this page).

The line appears only after someone opens the dashboard, which is when it matters. Fastify was not affected in the spike.

### Cross-origin pages and CORS

The dashboard never sends CORS allow headers, whatever your CORS setup. Preflight (`OPTIONS`) requests, though, are answered by your CORS layer, not Nestrix, with your allow headers. So a page on another origin could send a request to the dashboard but could not read the answer, and in `'auto'` mode the cookie is `SameSite=Strict`. For the read-only routes this is a known limit and not a hole. The one route that changes state, starting a [profiler](#profiler) capture, has its own protection: it refuses any request that is not same-origin, whatever the preflight answered.

### Memory and the `store` option

The dashboard keeps recent traces in memory, bounded by two limits, and the oldest trace (the one whose first span arrived earliest, with its error items) is evicted first when either is reached. Nothing is written to disk. While the dashboard is off, nothing is stored.

<!-- sample: dashboard-store -->

```ts
import { Module } from "@nestjs/common";
import { NestrixModule } from "@nestrix-js/nestjs";

@Module({
  imports: [
    NestrixModule.forRoot({
      store: {
        // The dashboard keeps whichever limit is reached first, oldest trace evicted first.
        maxTraces: 500,
        maxBytes: 16 * 1024 * 1024,
      },
    }),
  ],
})
export class AppModule {}
```

- `maxTraces` counts traces held, listed or not. `maxBytes` is an **estimate** of the heap the stored spans use, computed as each span is copied (not by serialising it). It was measured at 1.12 to 1.22 times the real heap growth for the three trace shapes below, so real use is below the estimate. A single span estimated larger than `maxBytes` is dropped and logged once.
- Defaults: `maxTraces` 5,000 and `maxBytes` 32 MiB. Measured on darwin-arm64 with Node 26 (`benchmarks/results/dashboard.md`): a trace of one server span holds about 1.4 KB of heap, a server span plus five client spans (a typical request) about 4.0 KB, and a trace of 51 spans with attributes and an exception about 27.8 KB. A full store therefore holds about 7 MiB (single-span traces), 19.5 MiB (typical traces, stopped by `maxTraces`) or 28 MiB (51-span traces, about 1,050 of them, stopped by `maxBytes`) of heap. Your traces may be larger or smaller; if the dashboard should reach further back, raise `maxTraces` and watch your own heap.
- Cost per request, with the dashboard on and export off, saturating one core: about 6 microseconds more per request (throughput 15% lower on a route that costs about 36 microseconds without it; a handler that calls a database costs a thousand or more). Route statistics are about 70 ns of that; the rest is copying the span into the store. Live heap with a full store of single-span traces was 10.5 MB higher than with the dashboard off. These were measured with the dashboard page closed; it adds the requests it makes while open.
- Beyond the store: a bounded queue of spans waiting to be copied (at most 4,096; a burst beyond that is dropped and counted), and the route statistics (typed arrays per key, at most 500 keys).
- There is one store per process. The first Nestrix app to create it sets its limits, and a later app's different `store` option is ignored with one log line. A store that `nestrixSpanProcessor()` created first still takes the module's limits, if no span has reached it yet.

### What the dashboard shows

The dashboard shows the spans in its store, and the [privacy defaults](#privacy) apply to them: no request or response bodies, no query bind parameters and no headers outside the allowlist. Nestrix's own redaction (listed query keys, the always-redacted headers, credentials in `url.full`) and your `redact` hook run on every span before it is stored, **including spans from other instrumentations**; a span `redact` drops never reaches the dashboard. This holds when your app owns the SDK too: the dashboard's copy is redacted, while your own exporters still get the span as it was.

Redaction runs shortly after the span ends, not in the request, so a span waits unredacted in a small in-memory queue until then. Free text is not cleaned by key: exception messages, stack traces and status messages are stored and shown as they are, and another instrumentation may record attributes Nestrix does not know about. Use `redact` for those, and look at what the dashboard shows in development before you enable it elsewhere.

## Options

Every option is optional. `NestrixModule.forRoot(options?)` and the object `forRootAsync`'s factory returns take the same shape. Invalid values (for example a `sampleRate` outside 0 to 1, or a non-positive queue size) throw. With `forRoot`, that happens when `forRoot()` is called, which is when your module file loads, and also with `enabled: false`. With `forRootAsync`, it happens when the factory's result is resolved during `NestFactory.create`. `export.otlp.timeoutMillis` is validated only when an endpoint resolves.

The package exports these types: `NestrixModuleOptions`, `NestrixModuleAsyncOptions`, `NestrixExportOptions`, `NestrixOtlpOptions`, `NestrixQueueOptions`, `NestrixIgnoreOptions`, `NestrixHttpOptions`, `RedactHook`, `RedactableSpan`, `UrlMatcher`, `TraceIds`, `NestrixLogRecord`, `NestrixUiOptions`, `NestrixUiTokenAuth`, `NestrixUiCustomAuth`, `NestrixStoreOptions`, `NestrixMetricsOptions`, `NestrixLogsOptions`, `NestrixMethodsOptions`, `NestrixIntegrationsOptions`, `NestrixSamplingOptions`, `NestrixErrorsOptions`, `NestrixEnhancerKind`, `ClassMatcher`, `NestInstrument`, `RecordErrorOptions`, the `NestrixExport…` status types and the `Bullmq…` types. The package also exports `NestrixModule`, `NestrixLogger`, `emitLog`, `getTraceIds`, `Span`, `withSpan`, `nestrixSpanProcessor`, `NestrixInstrument`, `nestrixInstrumentIf`, `composeInstrument`, `nestrixPreRequestHook`, `instrumentClient`, `recordError`, `setTraceAttributes`, `getExportStatus` and `bullmqTelemetry`. `SpanOptions` is not re-exported: import it from `@opentelemetry/api`.

<!-- sample: all-options -->

```ts
import { Module } from "@nestjs/common";
import { NestrixModule } from "@nestrix-js/nestjs";

@Module({
  imports: [
    NestrixModule.forRoot({
      enabled: true,
      serviceName: "my-api",
      resourceAttributes: { "deployment.environment.name": "production" },
      sampleRate: 0.25,
      export: {
        otlp: {
          endpoint: "http://otel-collector:4318",
          headers: { authorization: "Bearer my-token" },
          timeoutMillis: 10_000,
          compression: "gzip",
        },
        queue: {
          maxQueueSize: 2048,
          maxExportBatchSize: 512,
          scheduledDelayMillis: 5000,
        },
      },
      ignore: {
        paths: ["/health", /^\/metrics/],
        outgoing: ["https://o123.ingest.sentry.io/"],
      },
      http: {
        requestHeaders: ["x-correlation-id"],
        responseHeaders: ["cache-control"],
        redactQueryKeys: ["ticket"],
        recordPath: "raw",
        redactPathParams: ["inviteCode"],
        redactOutgoingPath: ["https://api.example.com/v1/invitations/:token"],
      },
      redact: () => undefined,
    }),
  ],
})
export class AppModule {}
```

That sample sets most options to their defaults, except where a default is "unset". The reference follows.

### Top level

| Option | Default | |
|---|---|---|
| `enabled` | `true` | `false` registers nothing at all. `NESTRIX_ENABLED=false` (or `0`) in the environment does the same and wins over `enabled: true`: it is a kill switch. |
| `serviceName` | `OTEL_SERVICE_NAME`, then the SDK's default | The `service.name` resource attribute. |
| `resourceAttributes` | none | Extra resource attributes. `OTEL_RESOURCE_ATTRIBUTES` is honoured too; these win. |
| `sampleRate` | `NESTRIX_SAMPLE_RATE`, else `1` | Head sampling ratio for new root traces, 0 to 1. Implemented as a parent-based ratio sampler, so an incoming `traceparent` decides for its trace, sampled or not. Below 1, a new trace the ratio leaves out is still recorded until its first span in this process (the request, the job) ends, and is exported anyway when it failed or was slow (see `sampling`); calls to other services carry the ratio's decision. Every exported local root carries `nestrix.sampling.probability`, the chance it had of being kept (`1` for a failed or slow one), which the standalone server uses to weight its counts. Ignored when your app owns the SDK. |
| `sampling.keepErrors` | `true` | Below `sampleRate` 1, export every trace in which a span failed (status error, unless every exception on it is expected; a 4xx is expected by default). Ignored when your app owns the SDK. |
| `sampling.keepSlowerThanMs` | `false` (off) | Below `sampleRate` 1, export every trace whose local root took longer than this many milliseconds (a positive number). Ignored when your app owns the SDK. See [Sampling](#sampling-keep-errors-and-slow-requests). |
| `maxSpansPerTrace` | `10000` | Most spans one trace records in this process; at least `100`; `false` turns the limit off. Spans past it are counted, not recorded. When your app owns the SDK, only Nestrix's own spans are limited. See [Large traces](#large-traces-maxspanspertrace). |
| `serviceVersion` | the chain in [Releases and users](#releases-and-users) | The `service.version` every trace carries. |
| `user` | none (off) | A synchronous function that returns the user id for a request, recorded as `user.id`. See [Releases and users](#releases-and-users). |
| `context` | none (off) | A synchronous function that returns attributes of a request (`{ 'tenant.id': ... }`), set on its server span. See [Tenants, request ids and other attributes](#tenants-request-ids-and-other-attributes). |
| `contextPropagation` | `{ keys: [] }` | Which `context` and `setTraceAttributes()` keys travel to the jobs a request queues (BullMQ metadata) and, with `outgoing: true`, in the `baggage` header of outgoing requests. See [Tenants, request ids and other attributes](#tenants-request-ids-and-other-attributes). |
| `contextPropagation.keys` | `[]` | At most 16 attribute names. Only these travel, and a worker reads back only the keys it lists itself. |
| `contextPropagation.outgoing` | `false` | `true` also sends the keys in the `baggage` header of outgoing `node:http` and `fetch` requests, to every downstream service. |
| `methods` | see below | Method spans for your own classes. Needs `NestrixInstrument`. See [`methods`](#methods). |
| `integrations` | see below | Database and cache spans. See [`integrations`](#integrations). |
| `export` | see below | Export settings. |
| `ignore` | none | Requests that get no span. |
| `http` | none | Extra allowlisted headers, redacted query keys and route parameters, and what `url.path` records. |
| `redact` | none | A synchronous hook that sees every exported span and every span the dashboard stores. |
| `ui` | `'auto'` | The embedded dashboard: `false`, `'auto'` or an object. See [Dashboard](#dashboard) and [`ui`](#ui). |
| `store` | see below | Limits of the dashboard's in-memory store. See [`store`](#store). |
| `logs` | `{ export: false }` | Log export over OTLP. See [Logs](#logs). |
| `logs.export` | `false` | Send `NestrixLogger` and `emitLog()` records over OTLP to `/v1/logs`, under the same rule as metrics (see [One rule for every signal](#a-host-that-already-runs-an-opentelemetry-sdk)). Needs `@opentelemetry/sdk-logs` and `@opentelemetry/exporter-logs-otlp-http`. See [Logs](#logs). |
| `metrics` | on | Request-duration and runtime metrics. See [Metrics](#metrics) and [`metrics`](#metrics-option). |
| `errors` | see below | Which recorded exceptions count as errors. See [Errors](#errors-occurrences-expected-exceptions-recorderror). |
| `errors.expected` | mapped status below 500 | Which recorded exceptions are expected answers rather than errors: an array of classes (`instanceof`), class names or `RegExp`s (added to the default), a synchronous function (`true`, `false`, `undefined` for the default), or `false` for none. See [Errors](#errors-occurrences-expected-exceptions-recorderror). |

### `methods`

Method spans need `instrument: NestrixInstrument` in `main.ts`; see [Method spans](#method-spans-level-2). Without it these options do nothing.

| Option | Default | |
|---|---|---|
| `methods` | an object, `'entry'` or `false` | Which methods get spans. `'entry'`: only those that [start work of their own](#only-the-start-of-work). `false`: none, so scheduled runs and outbox messages leave no trace either. |
| `methods.include` | none | Classes traced in addition to your own: a class, an exact name or a `RegExp`. |
| `methods.exclude` | none | Classes never traced, in the same forms. Wins over `include`. |
| `methods.enhancers` | `false` | `true` for guard, pipe, interceptor and filter spans, or an array such as `['guard']` for some. |
| `methods.minDurationMs` | `0` | Leaves out the span of a call that took less than this many milliseconds, did not fail and whose span nothing used while it ran (no child span, no log line, no attribute). `0.05` drops most trivial methods. The Classes page still counts every call. |

### `integrations`

| Option | Default | |
|---|---|---|
| `integrations` | an object | Database and cache spans. See [Database and cache spans](#database-and-cache-spans-level-3). |
| `integrations.pg` | `true` | On when `pg` is installed. `false` turns it off. `{ poolWaitThresholdMillis }` sets when a pool wait gets a `pg.pool.connect` span (default `5` ms; `false` for none). `{ rootSpans: true }` also keeps queries that run outside any trace (dropped by default since 0.9.0). `{ transactions: false }` leaves out `BEGIN`, `COMMIT`, `ROLLBACK`, `SAVEPOINT` and the like unless they fail. A `BEGIN` sent in one query with only `SET LOCAL` or `SELECT set_config('…', '…', true)` (row-level security) goes too; sent with any other statement it keeps its span. See [Database and cache spans](#database-and-cache-spans-level-3). |
| `integrations.mysql2` | `false` | Opt-in. Once on, mysql2 swallows an unhandled query error instead of crashing. `true`, or `{ rootSpans: true }` to also keep queries that run outside any trace (dropped by default). |
| `integrations.ioredis` | `false` | Opt-in, with the same kind of swallowed error. `true`, or `{ rootSpans: true }` to also keep commands that run outside any trace (dropped by default). |

An invalid `methods` or `integrations` value throws, like the other options.

### `export.otlp`

| Option | Default | |
|---|---|---|
| `export.otlp` | an object, or `false` | `false` turns off all OTLP export (traces, logs and metrics) even when the environment sets an endpoint. The same `endpoint` and `headers` feed `/v1/traces`, `/v1/logs` and `/v1/metrics`. |
| `export.otlp.endpoint` | `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` (used as given), then `OTEL_EXPORTER_OTLP_ENDPOINT` | Base URL such as `http://localhost:4318`; `/v1/traces` is appended. With no endpoint anywhere, nothing is exported. |
| `export.otlp.headers` | `OTEL_EXPORTER_OTLP_HEADERS` and `OTEL_EXPORTER_OTLP_TRACES_HEADERS` | Headers sent with every export request, for example an API key. The option wins over both variables, key by key; the traces variable wins over the generic one. |
| `export.otlp.timeoutMillis` | `10000` | Timeout per export request. Positive integer. |
| `export.otlp.compression` | `OTEL_EXPORTER_OTLP_COMPRESSION` and its `_TRACES_`, `_LOGS_` and `_METRICS_` forms, then `gzip`; `none` when the endpoint is this machine (`localhost`, `127.x.x.x`, `[::1]`) | `"gzip"` or `"none"`, for the request bodies of all three signals. Every OTLP receiver must accept gzip. |

### `export.queue`

| Option | Default | |
|---|---|---|
| `export.queue` | an object | The buffer between your app and the exporter. |
| `export.queue.maxQueueSize` | `2048` | Spans buffered before new ones are dropped (counted, and logged once). See [sizing the export queue](#export-health-getexportstatus). |
| `export.queue.maxExportBatchSize` | `512` | Spans per export request; up to four requests are on the network at once while exports succeed. Must not exceed `maxQueueSize`. |
| `export.queue.scheduledDelayMillis` | `5000` | How often a partial batch is exported. A full batch is exported at once. |

All three must be positive integers.

### `export.profiler`

| Option | Default | |
|---|---|---|
| `export.profiler` | `false` | Lets the [standalone server](../../apps/server/README.md) take CPU profiles of this instance ([remote profiling](#remote-profiling-from-the-standalone-server)). Needs a base endpoint: `export.otlp.endpoint` or `OTEL_EXPORTER_OTLP_ENDPOINT` (a full `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` alone is not enough), and `export.otlp` not `false`; otherwise one line says it is off. With a base from `export.otlp.endpoint` it sends the same headers as the trace export. With a base from `OTEL_EXPORTER_OTLP_ENDPOINT` it sends only `OTEL_EXPORTER_OTLP_HEADERS` and `export.otlp.headers`, never `OTEL_EXPORTER_OTLP_TRACES_HEADERS`, because that variable belongs to the traces URL (which may be your Nestrix server, with a Collector as the generic endpoint) and the ingest key must not reach another host. To check in with a server, set `export.otlp.endpoint`. A non-boolean throws. |

### `export.onFailure`

| Option | Default | |
|---|---|---|
| `export.onFailure` | unset | `({ signal, reason, httpStatus, error? }) => void`, called once per failed export of Nestrix's own pipeline (traces, logs and metrics) after the exporter's own retries: exactly when `getExportStatus()`'s `failures` total for that signal goes up ([Export health](#export-health-getexportstatus)). Not called when your own OpenTelemetry SDK owns the signal. A non-function throws. |

### `ignore`

| Option | Default | |
|---|---|---|
| `ignore.paths` | none | Incoming requests that get no server span. Matched against the request path without the query string. A string must equal the path exactly: `"/health"` does not match `"/health/live"`. |
| `ignore.outgoing` | none | Outgoing requests that get no client span and no `traceparent` header. Matched against the recorded `url.full` (credentials removed, listed query values already `REDACTED`; the path as sent, before `http.redactOutgoingPath`). A string is a **prefix**, for example `"https://o123.ingest.sentry.io/"`. |

A matcher is a string, a `RegExp` or a function. In `ignore.paths` a `RegExp` is applied with `search`, so the `g` flag and `lastIndex` do not matter. In `ignore.outgoing` its `lastIndex` is reset to 0 and `test` is called. A function receives the path or URL and must return `true` to match. A matcher that throws counts as a match, and the failure is counted. Matcher failures have no public accessor. Spans dropped because the queue is full are logged and counted in `getExportStatus()`.

<!-- sample: ignore -->

```ts
import { Module } from "@nestjs/common";
import { NestrixModule } from "@nestrix-js/nestjs";

@Module({
  imports: [
    NestrixModule.forRoot({
      ignore: {
        // A string matches the request path exactly: "/health" does not match "/health/live".
        paths: ["/health", /^\/health\//, (path) => path.endsWith(".map")],
        // A string is a prefix of the recorded url.full. Add your error reporter's ingest host.
        outgoing: ["https://o123.ingest.sentry.io/", /\/internal\//],
      },
    }),
  ],
})
export class AppModule {}
```

An ignored request gets no Nestrix span, but other tools' spans inside it are not suppressed.

### `http`

The lists add to the privacy defaults below; they never replace them.

| Option | Default | |
|---|---|---|
| `http.requestHeaders` | none | Extra request headers recorded as `http.request.header.<name>`. |
| `http.responseHeaders` | none | Extra response headers recorded as `http.response.header.<name>`. |
| `http.redactQueryKeys` | none | Extra query-string keys whose values are replaced by `REDACTED`. With several apps in one process, log export (`logs.export`) uses the keys of the first app that enabled it. |
| `http.recordPath` | `'raw'` | What the server span records as `url.path`. `'raw'`: the path as sent, with the values of `http.redactPathParams` written as `REDACTED`. `'template'`: the matched route template (`/invitations/:token`, the same value as `http.route`); a request that matched no route (a 404) records no `url.path`. `ignore.paths` always matches the raw path. |
| `http.redactPathParams` | none | Extra route parameter names (`token` for `/invitations/:token`) whose values are written as `REDACTED` in `url.path`, case-insensitive. Added to the default list (see Privacy). |
| `http.redactOutgoingPath` | none | Path patterns whose `:name` segments are written as `REDACTED` in an outgoing request's `url.full`: `'/v1/invitations/:token'`, or with an origin, `'https://api.example.com/v1/invitations/:token'`. `*` matches any one segment; other segments must be equal; a pattern matches the start of the path. A `RegExp` runs on the path, and each capture group (or the whole match) becomes `REDACTED`. |

### `redact`

A hook for the spans Nestrix exports and the spans the dashboard stores. See [Privacy](#privacy).

### `ui`

`ui` is `false` (no dashboard), `'auto'` (the same as `{}`) or an object. Everything about what these do is in [Dashboard](#dashboard).

| Option | Default | |
|---|---|---|
| `ui` | `'auto'` | `false` turns the dashboard off: no routes, no store, no route statistics. |
| `ui.enabled` | `'auto'` | `'auto'`: served only when `NODE_ENV` is `development` or unset, to loopback requests that carry the startup token cookie. `true`: served in any environment to requests that pass `auth`; without `auth` the dashboard stays off and an error is logged. `false`: off. |
| `ui.path` | `'/_nestrix'` | Where the dashboard is served, outside the global prefix and versioning. Starts with `/`; characters `A-Z a-z 0-9 . _ ~ / -`; not `/`, no empty, `.` or `..` segment. |
| `ui.auth` | none | `{ token }` (at least 32 characters; `Authorization: Bearer`, or the `<path>/auth?token=` link once per browser) or `{ authorize(request) }` (async allowed; the raw request, before any Nest guard; only `true` allows). Required when `enabled` is `true`. With `'auto'` it applies in addition to the local-only rules. |
| `ui.startupToken` | `true` | `'auto'` mode only. `false` drops the startup token check and its log link; a same-host reverse proxy then exposes the dashboard when `NODE_ENV` is unset. |
| `ui.profiler` | `true` | The on-demand CPU [profiler](#profiler). Offered only where the dashboard is authenticated (`enabled: true`, or `'auto'` with the startup token or `auth`). `false` removes it and its routes. |
| `ui.logs` | `true` | Keep `NestrixLogger` lines and `emitLog()` records next to their trace in the dashboard store ([Logs next to the trace](#logs-next-to-the-trace)). `false` keeps none; the logger still prints and the correlation ids are unchanged. |

An invalid `ui` value (wrong type, bad path, short token, both `token` and `authorize`) turns the dashboard off and logs an error; it does not throw.

### `store`

| Option | Default | |
|---|---|---|
| `store.maxTraces` | `5000` | Traces the dashboard keeps. Positive integer. |
| `store.maxBytes` | `33554432` (32 MiB) | Estimated bytes of stored spans. Positive integer. |

Ignored while the dashboard is off. See [Memory and the `store` option](#memory-and-the-store-option).

### `metrics` option

| Option | Default | |
|---|---|---|
| `metrics` | an object | `false` records no metrics at all. See [Metrics](#metrics). |
| `metrics.runtime` | `true` | Event-loop delay, V8 heap, RSS and CPU time. `false` keeps the request histogram only. |
| `metrics.export` | `true` | `false` turns Nestrix's own OTLP metric export off and keeps recording through the API, so a `MeterProvider` your app registers still receives the metrics. |

## Environment variables

| Variable | Effect |
|---|---|
| `NESTRIX_ENABLED` | `false` or `0` (any case) registers nothing at all, and `NestrixInstrument` leaves instances untouched. Importing the package then loads neither the OpenTelemetry SDK nor the exporters nor the dashboard code: they are loaded with `import()` while Nest builds an app that has Nestrix on. |
| `NESTRIX_SAMPLE_RATE` | Default for `sampleRate`, read only when `sampleRate` is not set in code: a decimal from 0 to 1 (`0.1`). Anything else (`10%`, `1e-1`, `abc`) is a startup error naming the variable; blank is unset. |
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
| `OTEL_EXPORTER_OTLP_LOGS_HEADERS` | Same format, for logs; wins over the generic variable key by key. |
| `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT` | Full metrics URL, used as given, when `export.otlp.endpoint` is not set. Does not switch export on by itself. |
| `OTEL_EXPORTER_OTLP_METRICS_HEADERS` | Same as the headers variable, for metrics; wins over the generic one key by key. |
| `OTEL_EXPORTER_OTLP_HEADERS_FILE` | Path to a file holding the value of `OTEL_EXPORTER_OTLP_HEADERS` (a Docker or Kubernetes secret), same format; read once at startup, trimmed. `OTEL_EXPORTER_OTLP_HEADERS` wins when both are set, and `export.otlp.headers` wins over both, key by key. A file that is missing, unreadable or empty logs one error (the path, never the content) and Nestrix exports without those headers; the app starts. |
| `OTEL_EXPORTER_OTLP_TRACES_HEADERS_FILE` | The same, for `OTEL_EXPORTER_OTLP_TRACES_HEADERS`. |
| `OTEL_EXPORTER_OTLP_LOGS_HEADERS_FILE` | The same, for `OTEL_EXPORTER_OTLP_LOGS_HEADERS`. |
| `OTEL_EXPORTER_OTLP_METRICS_HEADERS_FILE` | The same, for `OTEL_EXPORTER_OTLP_METRICS_HEADERS`. |
| `OTEL_EXPORTER_OTLP_COMPRESSION` | `gzip` or `none`, for every signal. Unset: gzip, except to this machine. `none` turns it off. |
| `OTEL_EXPORTER_OTLP_TRACES_COMPRESSION`, `OTEL_EXPORTER_OTLP_LOGS_COMPRESSION`, `OTEL_EXPORTER_OTLP_METRICS_COMPRESSION` | The same, for one signal; wins over the generic one. |
| `OTEL_METRIC_EXPORT_INTERVAL` | Milliseconds between metric exports. Default `60000`; a value that is not a positive integer is ignored. |

An option always wins over the variable of the same meaning. Nestrix itself reads no other `OTEL_*` variables. In particular `OTEL_TRACES_SAMPLER`, `OTEL_TRACES_SAMPLER_ARG`, `OTEL_SDK_DISABLED` and `OTEL_EXPORTER_OTLP_PROTOCOL` are not read: use `sampleRate` (or `NESTRIX_SAMPLE_RATE`) and `enabled` (or `NESTRIX_ENABLED`), and note that export is OTLP/HTTP with protobuf only. The OTLP exporter Nestrix uses reads some on its own, though:

- `OTEL_EXPORTER_OTLP_TIMEOUT` has no effect: Nestrix always passes `timeoutMillis` (default 10000).
- `OTEL_EXPORTER_OTLP_CERTIFICATE`, `…_CLIENT_CERTIFICATE` and `…_CLIENT_KEY` (and their `_TRACES_` forms) have no effect through Nestrix: the exporter uses them only to build its default HTTP agent, and Nestrix supplies its own agent factory, which wins in the exporter's configuration merge. Use a collector or proxy in front for mutual TLS.

When your app owns the SDK, the export variables are your SDK's business, not Nestrix's.

## What is traced

- **Incoming HTTP.** One server span per request, named `METHOD /route/template` (or `METHOD` when no route matched, as for a 404), with the OpenTelemetry HTTP attributes, `code.function.name` (`Controller.handler`), the status, and the first exception a handler or pipe threw as an exception event. An incoming `traceparent` is continued. If the client goes away before the response finishes, the span carries `nestrix.http.aborted = true`.
- **Outgoing HTTP.** `node:http` and `fetch` (undici) calls get a client span named `METHOD`, and a `traceparent` header unless the request already has one. A request made with no active parent span gets no span and no header, so background traffic (a health poller, an error reporter's transport outside a request) is not traced. If the response body is never read, the span ends at the response head and carries `nestrix.http.body = "not consumed"`: for `node:http`, on the next turn of the event loop if nothing is reading; for `fetch` and undici, after 30 seconds. The 30 seconds restart with each body chunk. A `node:http` caller that starts reading on a later tick also gets a head-only span. A body the caller cancels after the response head is marked `"cancelled"` and is not an error. A request whose method is not in the HTTP conventions' list gets the span name `HTTP` and `http.request.method = "_OTHER"`; this applies to server spans too.
- **Exceptions.** A handler's or pipe's exception is recorded on the server span. A guard's is too with `instrument: NestrixInstrument`, unless your app has its own OpenTelemetry SDK or message handlers: then, as without `instrument`, guards run before Nestrix's interceptor, so a guard rejection keeps its route name and records no exception event. Report it from your own exception filter with [`recordError`](#errors-occurrences-expected-exceptions-recorderror), which counts an exception once wherever else it was recorded. An exception recorded again on its way up (method spans, the server span) is marked `nestrix.exception.propagated` and counted once; one that maps to a status below 500 is marked `nestrix.exception.expected` and not counted as an error.
- **Process errors.** An uncaught exception becomes an exception event on the active request span, or a short span of its own. An unhandled rejection is seen only under Node's default `--unhandled-rejections=throw`. Best effort: the process usually exits before that span is exported. Nestrix adds an `uncaughtExceptionMonitor` listener only and never changes whether the process crashes.
- **Your own classes' methods.** With one line in `main.ts`; see [Method spans](#method-spans-level-2).
- **Database and cache calls.** `pg` by default, `mysql2` and `ioredis` on request; see [Database and cache spans](#database-and-cache-spans-level-3).
- **Background jobs.** See [BullMQ](#background-jobs-bullmq); scheduled methods are in [Method spans](#method-spans-level-2).
- **Microservice messages.** See [Microservices](#microservices).
- **Your own spans.** See [Custom spans](#custom-spans).

**Timers, and work that goes on after the end.** Node.js keeps the active span for whatever a request or a job starts, so a `setInterval()` that renews a lock would add spans to that trace for as long as the app runs. Such work leaves the trace. What starts 10 seconds or more after the end of the trace's first span in this process (the request, the job), under a span that has ended too, gets a trace of its own, linked to that span, and `sampleRate` decides on it anew.

- **What stays:** everything while the request or the job runs; an audit row written right after the response; and what a handler does after its client left, or a method that nobody awaits, for as long as it runs.
- **A query or a Redis command made right in the timer's callback** then gets no span, as [outside any trace](#database-and-cache-spans-level-3), so a heartbeat does not fill the trace list. `rootSpans: true` keeps it, and in a method of your own class or in `withSpan()` it is part of that span's trace.
- **Work counts as running through its span.** Without method spans (`methods: 'entry'` or `false`), put long work that nobody awaits in `withSpan(name, fn)`; otherwise what it does after those 10 seconds is late too.
- **With an OpenTelemetry SDK of your own** nothing leaves: such work stays in the trace it came from, unless you start it with `withSpan(name, fn, { root: true })`.

Server spans carry no `client.address` (the caller's IP is personal data), `server.address` or `server.port`. Client spans record `server.address` and `server.port` of the host they call.

Known limit: on `@nestjs/platform-node`, the `Content-Type` and `Content-Length` response headers are missing from server spans, because that adapter hands them to Node in a way public API cannot read.

## Method spans (level 2)

HTTP spans need no setup. To also get a span for each method your own classes run, pass Nestrix's `instrument` object to `NestFactory.create`. This is Nest's own `instrument` option, which hands every instance to a decorator as it is created.

<!-- sample: main-instrument -->

```ts
import { NestFactory } from "@nestjs/core";
import { NestrixInstrument } from "@nestrix-js/nestjs";
import { AppModule } from "./app.module.js";

export async function bootstrap(): Promise<void> {
  const app = await NestFactory.create(AppModule, {
    // Level 2: lets Nestrix wrap your own classes' methods as they are created.
    instrument: NestrixInstrument,
  });
  await app.listen(3000);
}
```

Nest accepts one `instrument` object. If another tool needs it too, combine them with `composeInstrument`; each decorator is guarded, so one that throws leaves the instance as it was and does not stop the others:

<!-- sample: compose-instrument -->

```ts
import { NestFactory } from "@nestjs/core";
import { composeInstrument, NestrixInstrument } from "@nestrix-js/nestjs";
import { AppModule } from "./app.module.js";

// Another tool's `instrument` object, with the same `instanceDecorator` shape.
declare const otherTool: { instanceDecorator: (instance: unknown) => unknown };

export async function bootstrap(): Promise<void> {
  const app = await NestFactory.create(AppModule, {
    instrument: composeInstrument(NestrixInstrument, otherTool),
  });
  await app.listen(3000);
}
```

**When Nestrix is switched off.** With `NESTRIX_ENABLED=false`, or when every `NestrixModule` in the process is a `forRoot({ enabled: false })`, `NestrixInstrument` leaves every instance exactly as Nest created it: no wrappers, no own properties. The same goes for an `enabled: false` returned from `forRootAsync`, and for a class or method that gets no spans: a wrapper is only put on a method that has them. When the configuration is known before `NestFactory.create`, `nestrixInstrumentIf` leaves the instrument out altogether:

<!-- sample: instrument-if -->

```ts
import { NestFactory } from "@nestjs/core";
import { nestrixInstrumentIf } from "@nestrix-js/nestjs";
import { AppModule } from "./app.module.js";

export async function bootstrap(): Promise<void> {
  // Read before Nest builds the app: the same setting your forRootAsync factory uses.
  const tracing = process.env.TRACING !== "off";
  const app = await NestFactory.create(AppModule, {
    // `NestrixInstrument` when true; `undefined` (no instrument at all) when false.
    instrument: nestrixInstrumentIf(tracing),
  });
  await app.listen(3000);
}
```

A method span is named `Class.method` and carries `code.function.name`, `nestrix.class`, `nestrix.method` and `nestrix.component` (`controller`, `service`, `repository`, `processor`, `guard`, `pipe`, `interceptor`, `filter` or `provider`; a class is a `service` or `repository` when its name ends in `Service` or `Repository`). A throw is recorded on the span and rethrown unchanged. Spans nest under the request's server span: controller, then service, then repository, then the database span.

**What is traced by default: your own classes.** Nestrix traces the controllers, services, repositories and queue processors that **your application's modules list**. It finds them from the static `@Module()` metadata: starting at the root module, it follows `imports` entries that are module classes and takes the classes listed in `controllers` and `providers`. So:

- Providers that come from a library are not traced. Libraries register theirs through dynamic modules (`ConfigModule.forRoot()`, `TypeOrmModule.forFeature()`, `BullModule.registerQueue()`), and tracing them would put `@nestjs/schedule`'s and `@nestjs/config`'s internals in every trace.
- A module that defines `forRoot`, `forRootAsync`, `forFeature`, `forFeatureAsync`, `register` or `registerAsync` is not entered, even when you import it by class. So a service provided by **your own** dynamic module is not traced until you `include` it. Library modules that list providers in plain `@Module()` metadata (`HttpModule`, `TerminusModule`) are left out for the same reason.
- Guards, pipes, interceptors and filters get no span by default; set `methods.enhancers`. A guard's exception is then recorded too.

<!-- sample: methods-options -->

```ts
import { Injectable, Module } from "@nestjs/common";
import { NestrixModule } from "@nestrix-js/nestjs";

// Provided by your own dynamic module, so not traced unless included.
@Injectable()
export class PaymentsGateway {}

@Module({
  imports: [
    NestrixModule.forRoot({
      methods: {
        // A class, an exact name or a RegExp. Added to the app's own classes.
        include: [PaymentsGateway, /Client$/],
        // Never traced. Wins over `include`.
        exclude: ["HealthService"],
        // Guards, pipes, interceptors and filters. Default false; true is all four.
        enhancers: ["guard"],
      },
    }),
  ],
})
export class AppModule {}
```

`exclude` wins over `include`, which wins over `enhancers`, which wins over the own-class default. `methods: false` turns method spans off. Nestrix's own providers are never traced.

#### Only the start of work

`methods: 'entry'` makes no spans for ordinary methods, only for the three kinds below that start work of their own. Requests, queries, outgoing calls, jobs and errors are traced as before, and a request still names its handler. It is the setting for production when the app's CPU matters more than which method took the time; switch it to an object while you look for something slow. The [classes view](#classes-view-and-app-map) then has only those three kinds.

**Only inside a trace.** A method called with no active span, such as startup work in `onModuleInit` or a WebSocket gateway handler, gets no span: a root span there would only fill the trace list. It is still counted in the [classes view](#classes-view-and-app-map). Three kinds of method are the exception, because they start work of their own:

- **Scheduled methods** (`@Cron`, `@Interval` and `@Timeout` from `@nestjs/schedule`) start a new root trace on every run, with `nestrix.entry = "scheduled"`, linked to whatever span was active when the timer fired. They never hang under one old trace.
- **A BullMQ `@Processor`'s `process`** is a child of the job's consumer span when BullMQ's telemetry is on, and a new root with `nestrix.entry = "job"` otherwise. See [BullMQ](#background-jobs-bullmq).
- **An `@OnOutboxMessage()` handler of `@nestjs/outbox`** starts a new root trace for every delivery, with `nestrix.entry = "message"`. See [Outbox messages](#outbox-messages-nestjsoutbox).

Things to know:

- The wrappers are installed as each instance is created, before Nest reads your routes, so a method-level `@UseGuards` keeps applying and a guarded route still returns 403. There is no `Proxy`: `this` stays the real instance (`#private` members work) and the class's prototype is untouched.
- **The promise a traced method returns must be handled by its caller.** The caller gets a promise derived from the original. A method that handles its own promise (`p.catch(log); return p`) while its caller ignores the return value turns a rejection into an unhandled one, and under Node's default `--unhandled-rejections=throw` the process exits where it would not have without the span. A method that returns a memoised promise returns a new promise object on each call. Observables and other thenables are returned untouched, and their span ends when the method returns.
- **Under `@nestjs/testing`, method spans need Nest 12.7 or later:** pass `{ instrument: NestrixInstrument }` as the second argument of `Test.createTestingModule`. Before 12.7 the testing module has no such option, so there are no method spans (HTTP spans still work) and the classes view stays empty.

## Database and cache spans (level 3)

A database span is a child of the method or request that ran the query, so a slow query appears under the service that issued it. Spans use the OpenTelemetry database conventions: `db.system.name` (`postgresql`, `mysql` or `redis`), `db.operation.name`, `db.query.text`, `db.namespace`, `server.address` and `server.port`.

<!-- sample: integrations -->

```ts
import { Module } from "@nestjs/common";
import { NestrixModule } from "@nestrix-js/nestjs";

@Module({
  imports: [
    NestrixModule.forRoot({
      integrations: {
        pg: { rootSpans: false }, // on by default; rootSpans: true keeps queries outside any trace
        mysql2: true, // opt-in: mysql2 then swallows unhandled query errors
        ioredis: { rootSpans: false }, // opt-in; true keeps commands outside any trace
      },
    }),
  ],
})
export class AppModule {}
```

| Library | Default | How |
|---|---|---|
| `pg` | on, when `pg` is installed | Wraps `Client.prototype.query`, `Pool.prototype.query` and `Pool.prototype.connect` (pool wait, below). Covers raw `pg`, `pg-cursor`, `pg-query-stream` and ORMs built on `pg` (TypeORM, Drizzle, Prisma on `@prisma/adapter-pg`, MikroORM). |
| `mysql2` | **off** | Subscribes to mysql2's tracing channels (mysql2 3.20 or later). |
| `ioredis` | **off** | Subscribes to ioredis's channels (ioredis 5.11 or later). |

**`pg` and nested copies.** An ORM may bring its own copy of `pg` (MikroORM pins one exactly). Nestrix wraps copies that are already loaded when it starts, and again at `onApplicationBootstrap`. A copy loaded at import time, or in a provider factory during startup, is traced. **A copy first loaded during a request is not**, and neither is any copy loaded after the last scan: its queries get no span.

**Why `mysql2` and `ioredis` are opt-in.** Both libraries change behaviour once anything subscribes to their tracing channels, and no way of subscribing avoids it. With `mysql2`, an event-emitter query that fails with no `'error'` listener raises `uncaughtException` and closes the connection when nothing is subscribed, and is **silently swallowed** when Nestrix subscribes. With `ioredis`, a failing command that nobody awaits raises `unhandledRejection` normally, and nothing when Nestrix subscribes. In a default app that is a crash turned into silence. Enable them only if you accept that: a bug that would have crashed in development will not.

**Queries and commands outside a trace.** A query or command that runs with no active span is dropped by default, because it belongs to no request, job or traced method and would otherwise be a trace of its own: for `pg` and `mysql2`, start-up migrations, a scheduler's or workflow engine's poll, a health check outside HTTP; for `ioredis`, the connection handshake and commands queued before the connection was ready. One app's first minute of migrations can otherwise be hundreds of one-span traces that crowd the trace list. `rootSpans: true` keeps them, each as a root span: `integrations: { pg: { rootSpans: true } }`, `mysql2: { rootSpans: true }`, `ioredis: { rootSpans: true }`. A query issued inside a request, a job's span or a traced method is unaffected, and so is a pool call that waits for a client released by another request: it still gets no span of that request's, whether it queued with `pool.query()`, `await pool.connect()` or `pool.connect(cb)`. One known limit: a query issued from inside a cursor or stream callback (`cursor.read(n, cb)`) runs in the context the client's socket was connected in, so with a client connected inside a trace it can become a child of that trace. Before 0.9.0, `pg` and `mysql2` kept these queries as root spans (D-115); `ioredis` has always dropped them (D-60). Dropped queries are not counted anywhere. The `pg.pool.connect` span was already recorded only inside a trace and is unchanged.

**What a span records.** The statement with literals replaced by `?` (strings, numbers, hex and boolean literals; `IN (...)` lists collapsed; comments dropped; cut to 2,048 characters). If Nestrix cannot parse a statement safely, it records a fixed placeholder, never the raw text. **Bind parameters are never recorded**, and there is no option to. For Redis the span records the command and its first argument (`GET user:1`), never values. A database span **covers the query only**: time spent waiting for a pooled connection is not in it, so a saturated pool shows as a gap before the span, not as a slow query. For `pg` that gap is measured and, above a threshold, labelled (below).

**`pg` pool wait.** Nestrix also wraps `Pool.prototype.connect` (which `pool.query()` uses too) and measures how long each acquisition waited for a client, so a slow query and a request that waited for a free connection look different:

- **Metrics**, through `@opentelemetry/api` (so your `MeterProvider` or Prometheus bridge sees them; nothing with `metrics: false`): `db.client.connection.wait_time` (histogram, seconds, every successful acquisition), `db.client.connection.count` with `db.client.connection.state` `idle` or `used`, and `db.client.connection.pending_requests` (callers queued for a client), read from the pool when a reader collects. Each carries `db.client.connection.pool.name`.
- **A `pg.pool.connect` span** inside a trace when an acquisition found no free client and waited at least `integrations.pg.poolWaitThresholdMillis` (default `5`): it fills the gap between the span that called `pool.connect()` and the first query. With a free client there is no span and no event, even if your code then blocks the event loop before the client arrives. `poolWaitThresholdMillis: false` turns the span off (the metrics stay); `0` adds one for every acquisition that had to wait.

The pool name is `host:port/database` from the first client the pool hands out (pg's resolved connection parameters; never the user or password), with an IPv6 host in brackets; pools with the same name are summed, and a pool appears once it has handed out a client. At most 256 pools are tracked; waits of pools past that are not recorded. A failed acquisition records no wait and no `pg.pool.connect` span; a failed `pool.query()` keeps its own error span. The wait often includes opening a new connection when the pool is below `max`, so the first requests after start can show a short `pg.pool.connect` span too. The names follow `@opentelemetry/semantic-conventions` 1.45.0, where they are still experimental and may be renamed. Decision D-98.

If the library is not installed the integration reports itself disabled and does nothing. An integration that is off subscribes to nothing.

## Background jobs (BullMQ)

BullMQ has its own OpenTelemetry support, through its `telemetry` option. Give it `bullmqTelemetry()` and it records its own spans and puts the trace context in each job:

<!-- sample: bullmq -->

```ts
import { BullModule, Processor, WorkerHost } from "@nestjs/bullmq";
import { Module } from "@nestjs/common";
import { bullmqTelemetry, NestrixModule } from "@nestrix-js/nestjs";

@Processor("emails")
export class EmailProcessor extends WorkerHost {
  // With `NestrixInstrument` in main.ts, `process` gets a span named "EmailProcessor.process".
  async process(): Promise<void> {}
}

@Module({
  imports: [
    BullModule.forRoot({
      connection: { host: "localhost", port: 6379 },
      // The one line: BullMQ records its own spans and carries the trace context in each job.
      telemetry: bullmqTelemetry({ tracerName: "my-app" }),
    }),
    BullModule.registerQueue({ name: "emails" }),
    NestrixModule.forRoot(),
  ],
  providers: [EmailProcessor],
})
export class AppModule {}
```

`telemetry` set on `BullModule.forRoot()` reaches the queues and the workers `@nestjs/bullmq` creates, in the API and in a separate worker process (`NestFactory.createApplicationContext`) alike. `bullmqTelemetry()` implements BullMQ's `Telemetry` interface on Nestrix's own `@opentelemetry/api`, with no dependency on `bullmq` or `bullmq-otel`, and looks its tracer up when BullMQ first uses it, so it works wherever and whenever you create it. Its options:

| Option | Default | What it does |
|---|---|---|
| `tracerName` | `"bullmq"` | The instrumentation scope of BullMQ's spans. |
| `version` | none | The scope version. |
| `enableMetrics` | `false` | Also gives BullMQ a meter: its job counters, job duration histogram and queue gauge, through the global `MeterProvider` (Nestrix's when `metrics` is on). |
| `meterName` | `tracerName` | The meter's scope. |
| `rootSpans` | `false` | Keeps BullMQ's internal spans that have no parent: the stalled-jobs check every 30 seconds in each worker, and `close` at shutdown. Each would be a trace of its own. |

It differs from `bullmq-otel` in three ways: a failed job marks its `process` span as an error, with the failure reason as the exception (BullMQ's interface has no way to set a status); the job's return value (`bullmq.job.result` on the "job completed" event) is never recorded, like a response body; and every method catches its own errors, so telemetry can never fail a `queue.add()` or a job. With `NestrixInstrument` ([level 2](#method-spans-level-2)), a `@Processor` class's `process` method also gets a method span with `nestrix.entry = "job"`. Nestrix does not wrap BullMQ: BullMQ makes the spans and Nestrix shows them.

**Why not `new BullMQOtel()`.** `bullmq-otel` 2.0 ships only CommonJS to Node, so in an ESM app it loads the CommonJS copy of `@opentelemetry/api` while Nestrix loads the ESM copy. `BullMQOtel` takes its tracer in its constructor, which, written inline in `BullModule.forRoot()`, runs when the module file is imported, before Nestrix registers its tracer provider; the tracer its copy hands out then never records, so BullMQ's spans are silently missing (the trace context still travels, so the processor's span hangs straight off the request). If you keep `bullmq-otel`, build it on first use. That records BullMQ's spans, without the three differences above:

<!-- sample: bullmq-otel-lazy -->

```ts
import { BullModule } from "@nestjs/bullmq";
import type { Telemetry } from "bullmq";
import { BullMQOtel } from "bullmq-otel";

// Built when BullMQ first uses it, after Nestrix has registered its tracer provider.
let otel: BullMQOtel | undefined;
const lazy = () => (otel ??= new BullMQOtel({ tracerName: "my-app" }));
const telemetry: Telemetry = {
  get tracer() {
    return lazy().tracer;
  },
  get contextManager() {
    return lazy().contextManager;
  },
};

export const queues = BullModule.forRoot({
  connection: { host: "localhost", port: 6379 },
  telemetry,
});
```

The trace shape, checked against BullMQ 6.9 with real Redis, in an ESM API and a separate worker process run with plain `node` (`test/e2e-phase3/jobs-node-esm.test.ts`) and in an Express app with Postgres (`test/e2e-phase3/jobs.test.ts`): a job added during a request stays in that request's trace.

```text
GET /orders                      server
  OrderController.place
    OrderService.place
      add emails.welcome         producer (BullMQ)
        process emails           consumer (BullMQ, runs later in the worker)
          EmailProcessor.process method span, nestrix.entry = "job"
          complete emails        (BullMQ; "fail emails" when the job failed)
```

The consumer span is a **child** of the producer span in the same trace, with no span link, so a request and the jobs it queued show as one trace, however much later the worker ran them. A job added outside a request (no active span) starts a trace of its own. Making a long or repeated job its own trace, linked to the request that queued it, is planned (D-78), not built. Without `telemetry`, the processor's method span (if `NestrixInstrument` is on) is a root span: nothing connects it to the request that queued the job. In the dashboard's request list, the `jobs` type filter shows traces that a job started.

## Outbox messages (`@nestjs/outbox`)

With `NestrixInstrument` ([level 2](#method-spans-level-2)), an `@OnOutboxMessage()` handler needs no setup: each delivery the relay makes is a trace of its own, with the methods, queries, logs and errors of the handler under it.

```text
outbox order.placed (order-mails)   consumer, nestrix.entry = "message", attempt 1
  MailService.send
    POST smtp.example.com           client
```

The root is named by topic and consumer. Its attributes: `messaging.system` (`nestjs_outbox`), `messaging.destination.name` (the topic), `messaging.consumer.group.name` (the consumer), `messaging.message.id`, `messaging.operation.type` (`process`), `nestrix.messaging.attempt` (1 on the first delivery), and those of a method span. **The payload and the headers of the message are never recorded.**

- A handler that throws makes a failed trace; each retry is another trace, with the next attempt. As for a job, its error is never an expected one.
- In the dashboard and the standalone server these traces are under the **Jobs** type filter. The head sampling rate and `tail` apply as to any other root.
- The trace is not linked to the request that published the message: `@nestjs/outbox` carries no trace context.
- A message the inbox skips as already processed runs no handler, so it has no trace. The relay's own queries (its polls, the inbox record) are not in the trace.
- A handler the application calls itself is an ordinary method span. For one that returns an Observable the span ends when the method returns, as for every method.

## Sampling: keep errors and slow requests

`sampleRate` (or `NESTRIX_SAMPLE_RATE` in the environment) samples new traces by ratio. When Nestrix owns the SDK and the rate is below 1, it also takes a local tail decision, so a failed or slow request is never lost to the ratio:

<!-- sample: sampling -->

```ts
import { Module } from "@nestjs/common";
import { NestrixModule } from "@nestrix-js/nestjs";

@Module({
  imports: [
    NestrixModule.forRoot({
      // One in ten traces, plus every failed request and every request slower than 1 s.
      sampleRate: 0.1,
      sampling: { keepErrors: true, keepSlowerThanMs: 1000 },
    }),
  ],
})
export class AppModule {}
```

- A new trace the ratio leaves out is still recorded. Its spans are held in memory until its first span in this process (the request's server span, a job's span) ends. The trace is then exported in full when a span in it failed (`keepErrors`, default on; expected exceptions such as a 4xx do not count) or that root took longer than `keepSlowerThanMs` (default off), and dropped otherwise.
- Other services see the ratio's decision: a `traceparent` sent from an undecided trace carries the sampled flag off (`-00`), so a downstream service does not record its part of a trace that is later kept here. An incoming `traceparent` decides for its trace as before; an unsampled one is not recorded at all.
- Every exported local root carries `nestrix.sampling.probability`: the ratio for a trace the ratio kept, `1` for one a rule kept. The standalone server weights its route counts by it, so its counts, error rates, SLOs and alerts stand for every request (an estimate).
- **Memory bound.** At most 10,000 spans are held in the whole process, over at most 10,000 undecided traces, and one trace holds at most `maxSpansPerTrace`. The dashboard's log lines for an undecided trace are held too, count against the same 10,000 (at most 50 per trace, and at most about 4 MiB of log text in the process; a line past either bound is dropped) and reach the store only if the trace is kept. Past the bound the oldest undecided trace that holds something is dropped, its spans are counted in `getExportStatus().traces.dropped`, and a log line says so once. Measured: 10,000 held method spans with four attributes each took about 9 MB of heap; spans with long attribute values (SQL text) take more, and method calls held without a span less (about 2 MB).
- **Cost.** Below rate 1 a request the ratio leaves out is still recorded until it ends. A method call in it that did not fail and whose span nothing used (no child span, no log line, no attribute) is held as a small record and becomes a span only if the trace is kept; every other span is recorded in full. Measured at rate 0.1 with 100 trivial calls per request: about 0.33 ms of CPU per request, 0.49 ms before 0.12.0. `methods.minDurationMs` lowers it further. `trace.getActiveSpan()?.isRecording()` is then `true` for unsampled requests too. `keepErrors: false` with no `keepSlowerThanMs` turns the tail decision off and gives plain head sampling.
- Route statistics, the Classes view and the request-duration metric are counted before sampling either way.

## Large traces: `maxSpansPerTrace`

A job that touches every row of a table can put thousands, or millions, of spans into one trace: one per query, per Redis command, per method call. Nothing can show a trace like that usefully, and every span costs memory, export bandwidth and storage. So Nestrix records at most `maxSpansPerTrace` spans of one trace in each process (default `10000`; at least `100`; `false` turns the limit off):

<!-- sample: max-spans -->

```ts
import { Module } from "@nestjs/common";
import { NestrixModule } from "@nestrix-js/nestjs";

@Module({
  imports: [
    NestrixModule.forRoot({
      // At most 5,000 spans per trace in this process; the rest are counted on the root span.
      maxSpansPerTrace: 5_000,
    }),
  ],
})
export class AppModule {}
```

- **Past the limit** a span is not recorded, and neither are its children. Spans that are already recorded stay; the trace keeps its first `maxSpansPerTrace` spans, root included.
- **What was left out is counted** by kind (`db`, `http-out`, `redis`, `messaging`, `app` for your own classes, `other`). When the trace's root span in this process ends (the request's server span, or the job's span), the counts are written on it: `nestrix.trace.spans_dropped` (the total) and `nestrix.trace.spans_dropped.<kind>`. A trace under the limit gets no such attribute. The dashboard and the standalone server read them and show how many spans were omitted.
- **Statistics stay exact.** Route statistics, the Classes view and the request-duration metric count every call before sampling, so a limited trace still counts in full there.
- **Other services.** A call made from a recorded span carries the usual `traceparent`, so the next service joins the trace as before. A call made from a span that was left out carries the trace id with the sampled flag off (`-00`), so a service that follows its parent's decision (the default `ParentBased` sampler) records nothing for it either. That keeps the rule "children of a left-out span are left out" across services, and it is the only choice an OpenTelemetry sampler has: a span that is not recorded is never marked sampled. Each service applies its own limit.
- **When your app owns the SDK**, Nestrix limits only the spans it creates itself (HTTP, method, database, outbound and microservice spans, and `@Span`/`withSpan`); your SDK's sampler decides the rest. A left-out Nestrix span is replaced by its parent, so whatever runs inside it (including other instrumentations' spans) is parented on the last recorded span, and calls it makes still go out sampled. The counts go on the first Nestrix span of the trace in this process.

The limit applies per process: a trace that crosses three services can have up to three times as many spans. The standalone server has its own cap per trace (`NESTRIX_MAX_SPANS_PER_TRACE`). For the per-span cost and how the counts are kept, see `docs/architecture.md` §4.5 in the repository.

## Microservices

With `@nestjs/microservices` installed, Nestrix traces messages in both directions and connects them to the request that sent them. The trace context travels in the message's metadata: inside the packet for TCP and Redis, in headers for NATS, RabbitMQ, Kafka and MQTT 5.

- **Handler spans.** A `@MessagePattern` handler gets a `SERVER` span and an `@EventPattern` handler a `CONSUMER` span, named `<transport> <pattern>` (`tcp sum`, `kafka orders.created`), with `messaging.system`, `messaging.destination.name` and `messaging.operation.type = "process"`. The span is a child of the caller's span when the message carries trace context, and ends when the handler's stream completes or errors. A trace that a message handler starts shows in the request list as type `other`, not `http`.
- **Client spans.** `send` gets a `CLIENT` span per subscription and `emit` a `PRODUCER` span. Nestrix adds the active trace context to each outgoing packet's metadata. With no active span (a message sent from a bare timer, say) there is no span and no metadata.
- **No setup** for clients registered through `ClientsModule` (found at startup; a call made before that is not traced), for microservice-only apps (`NestFactory.createMicroservice`), or for a hybrid app whose microservice is connected with `inheritAppConfig: true`.

**Hybrid apps.** By default `app.connectMicroservice(options)` gives the microservice its own configuration, which does not include the global interceptor that `NestrixModule` registers, so its handlers get no span. One line fixes that, and it also covers messages a guard rejects:

<!-- sample: microservices-hybrid -->

```ts
import { NestFactory } from "@nestjs/core";
import { Transport } from "@nestjs/microservices";
import { nestrixPreRequestHook } from "@nestrix-js/nestjs";
import { AppModule } from "./app.module.js";

export async function bootstrap(): Promise<void> {
  const app = await NestFactory.create(AppModule);
  app
    .connectMicroservice(
      { transport: Transport.TCP, options: { port: 4000 } },
      // Defers listener registration so the hook below is set in time.
      { deferInitialization: true },
    )
    .registerPreRequestHook(nestrixPreRequestHook);
  await app.startAllMicroservices();
  await app.listen(3000);
}
```

Without it, a hybrid app's handlers get no Nestrix span, and a span you start inside one is a new root although the trace context arrived. A message that both the hook and the interceptor see is traced once.

**Clients outside dependency injection.** A client built with `ClientProxyFactory.create()` or `new ClientTCP()` is not found automatically. Wrap it; `instrumentClient` returns the same client:

<!-- sample: microservices-client -->

```ts
import { ClientProxyFactory, Transport } from "@nestjs/microservices";
import { instrumentClient } from "@nestrix-js/nestjs";

// A client made outside dependency injection. `ClientsModule` clients need nothing.
export const client = instrumentClient(
  ClientProxyFactory.create({
    transport: Transport.TCP,
    options: { host: "localhost", port: 4000 },
  }),
);
```

**Another tool's dispatch hook.** A client has one dispatch-hook slot, and Nest offers no public way to read it. If a hook was already set on a client when Nestrix instruments it, Nestrix keeps yours, injects no trace context for that client and logs one line; that client still gets spans. If something sets a hook after Nestrix, it replaces Nestrix's, and Nestrix logs once when it notices a call completing without its hook.

**Transports.** Tested end to end with real brokers, as one connected trace across an HTTP request, a `send` and an `emit`: TCP, Redis, NATS, RabbitMQ, Kafka and MQTT 5.

- **MQTT 3** has no header channel, so handler spans there start new traces.
- **gRPC** was not tested. Its clients have no `send` or `emit`, so they get no client span, and its server handlers receive gRPC metadata that Nestrix does not read, so handler spans are roots.
- A custom transport is traced but named `rpc <pattern>` with no `messaging.system`. Kafka's `emitBatch` injects context but gets no span.
- `emit` is dispatched when it is called, whether or not anyone subscribes, so its span starts at the call.

## Releases and users

**Release.** Every trace carries `service.version`, so the request list can be filtered by release and a deploy that made things worse shows up. Nestrix takes the first of these that is set: the `serviceVersion` option, `service.version` in `resourceAttributes`, `service.version` in `OTEL_RESOURCE_ATTRIBUTES`, the `GIT_SHA` environment variable, then `npm_package_version` (set by `npm run` and `pnpm run`, not by `node dist/main.js`). When your app owns the SDK, its resource wins and these are ignored.

**User.** Which user made a request is personal data, so it is **off** unless you give `user`: a function that reads the request and returns a string or number. It runs once per recorded request (below `sampleRate` 1 that is every request while [sampling](#sampling-keep-errors-and-slow-requests) can keep one), as the response closes, with the object your guards get from `context.switchToHttp().getRequest()` (Express's `req`, Fastify's `FastifyRequest`, platform-node's `IncomingMessage`). Guards have run by then, so a `request.user` set by Passport's `AuthGuard` or your own guard is visible. It is `undefined` on a route with no guard, and when a guard rejected the request. The result is recorded as `user.id`, cut to 256 characters, and goes through `redact`. The function must be synchronous; a throw, a promise or any other result records nothing and never affects the request.

<!-- sample: release-user -->

```ts
import { Module } from "@nestjs/common";
import { NestrixModule } from "@nestrix-js/nestjs";

@Module({
  imports: [
    NestrixModule.forRoot({
      // The release shown in the dashboard. Without it Nestrix reads GIT_SHA, then npm_package_version.
      serviceVersion: process.env.GIT_SHA,
      // Off unless set. `request` is what your guards get; a guard sets `request.user`.
      user: (request: { user?: { id?: string } }) => request.user?.id,
    }),
  ],
})
export class AppModule {}
```

The dashboard's request list shows release and user columns when any stored trace has them, and filters by release, user and trace type (HTTP, jobs, scheduled).

## Tenants, request ids and other attributes

To answer "what happened to tenant X's requests and jobs" or "show me the trace of request id Y", put the tenant (or API client) on the trace and filter by it. Nothing here is recorded unless you configure it: a tenant id can be personal data.

**`context`.** A synchronous function, read like `user`: once per sampled request, with the request object your guards get, after they ran. It returns a plain object; each entry becomes an attribute of the request's server span.

<!-- sample: tenant-context -->

```ts
import { Module } from "@nestjs/common";
import { NestrixModule } from "@nestrix-js/nestjs";

@Module({
  imports: [
    NestrixModule.forRoot({
      // Off unless set. `request` is what your guards get, after they ran.
      context: (request: {
        user?: { tenantId?: string; clientId?: string };
      }) => ({
        "tenant.id": request.user?.tenantId,
        "app.client_id": request.user?.clientId,
      }),
      // Carried to the jobs the request queues; the worker must list the same keys.
      contextPropagation: { keys: ["tenant.id"] },
    }),
  ],
})
export class AppModule {}
```

Values are strings (cut to 256 characters), finite numbers or booleans; `undefined` skips a key. At most 32 keys; a name starts with a letter and uses letters, digits, `_`, `.` and `-`. Names Nestrix or the OpenTelemetry conventions own are refused: the `nestrix.`, `http.`, `url.`, `exception.`, `error.`, `server.`, `client.`, `network.`, `db.`, `messaging.`, `rpc.`, `service.`, `telemetry.`, `otel.`, `code.` and `user_agent.` prefixes, and `user.id` (that is the `user` option). A throw, a promise, a result that is not a plain object or an invalid entry records nothing for it and is counted; the request is never affected. Values go through `redact`.

**`setTraceAttributes(attributes)`.** For work without a request (a BullMQ job, a scheduled tick), or a value known only inside the handler: sets the same kind of attributes on the local root span of the current trace (the request's server span, the job's or tick's root span, else the active span). Same rules as `context`; it never throws and does nothing while Nestrix is disabled.

<!-- sample: tenant-job -->

```ts
import { Processor, WorkerHost } from "@nestjs/bullmq";
import type { Job } from "bullmq";
import { setTraceAttributes } from "@nestrix-js/nestjs";

@Processor("reports")
export class ReportProcessor extends WorkerHost {
  async process(job: Job<{ tenantId: string }>): Promise<void> {
    // On the job's root span; listed in contextPropagation.keys, it also reaches the jobs this one queues.
    setTraceAttributes({ "tenant.id": job.data.tenantId });
  }
}
```

**Jobs.** `contextPropagation.keys` (at most 16) lists the keys that travel, as W3C baggage, in the job metadata `bullmqTelemetry()` stores with each job. The worker reads back only the keys its own `contextPropagation.keys` lists and sets them on the job's consumer span, so a job queued by tenant `acme`'s request carries `tenant.id = acme` in the worker, and the jobs it queues carry it on. A value that arrived in an incoming request's `baggage` header is never passed on as the request's own: only values Nestrix set travel. Nestrix does not put them in the OpenTelemetry context's baggage, so a host propagator does not send them anywhere. The worker trusts its queue: every producer must list the same `contextPropagation.keys`, or must not run an SDK baggage propagator. Otherwise a client's incoming `baggage: tenant.id=...` header can be copied into job metadata by the host's propagator, and the worker reads it as the tenant. Listed keys replace any entry with the same key already in the host's baggage. Propagated values are sent as given: `redact` applies when spans are exported, not to the baggage. Nestrix's entries come first in the header and the whole header stays within 8192 characters; an entry that would not fit is skipped and counted.

**Outgoing requests.** With `contextPropagation: { keys, outgoing: true }` the same keys are also added to the `baggage` header of outgoing `node:http` and `fetch` requests. Every downstream service then receives your tenant ids, so leave it off unless they are your own.

**Filtering.** The trace list, the timeline, the error list and the error groups take `attr.<key>=<value>` (at most 4, all must match, the value compared exactly with the attribute's text: `12`, `true`). The value is the trace root's, else the first span's in the trace that has the key. The embedded dashboard accepts any well-formed key and offers the keys this process set or propagates (`meta.attributeFilters`); the [standalone server](../../apps/server/README.md) only the keys it indexes (`NESTRIX_INDEXED_ATTRIBUTES`).

**Request ids.** `x-request-id` is on the default header allowlist, so its value is recorded on the server span. The request list's search box also matches a recorded request id exactly (request or response header), so the id a customer quotes from an error answer finds its trace.

## Metrics

Nestrix records metrics through `@opentelemetry/api`'s metrics API. If your app registers a `MeterProvider` (the OpenTelemetry Node SDK does), it receives them as they are, with your readers and exporters.

- **`http.server.request.duration`**, a histogram in seconds with the bucket boundaries the HTTP semantic conventions advise, for every request, sampled or not: it is right at any `sampleRate` and under your own sampler. Attributes: `http.request.method`, `url.scheme` (`http` or `https`), `http.route` (when a handler matched), `http.response.status_code` (when a response was sent) and `error.type` (on the same rule as the span's error status). Requests under `ignore.paths` and the dashboard path are not counted.
- **Runtime metrics**, read only when a reader collects: `nodejs.eventloop.delay.p50`, `.p99` and `.max` (seconds, covering the time since the last collection by any reader, so with two readers each sees only the window the other left), `v8js.memory.heap.used` and `v8js.memory.heap.space.size` (bytes, per `v8js.heap.space.name`), `process.memory.usage` (RSS, bytes) and `process.cpu.time` (seconds, per `cpu.mode`). Names follow `@opentelemetry/semantic-conventions` 1.45.0, where they are still experimental and may be renamed. `v8js.memory.heap.limit` is deprecated there and not reported.
- **`pg` pool metrics** while the `pg` integration is on: `db.client.connection.wait_time`, `db.client.connection.count` and `db.client.connection.pending_requests`, per `db.client.connection.pool.name`. See [`pg` pool wait](#database-and-cache-spans-level-3).

With no `MeterProvider` registered and no export, nothing is recorded and the event-loop monitor does not run.

**Export.** When Nestrix owns the tracer provider and exports traces, it also exports metrics over OTLP/HTTP to `/v1/metrics` of the same endpoint (or `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT`), every 60 seconds (`OTEL_METRIC_EXPORT_INTERVAL`), with the same headers and timeout. This needs two optional packages:

```bash
pnpm add @opentelemetry/sdk-metrics@^3.1.1 @opentelemetry/exporter-metrics-otlp-http@^0.301.1
```

Without them Nestrix logs one line with that command and carries on; metrics stay API-only. Nestrix registers its own `MeterProvider` only when none is registered, never replaces yours, and flushes it on `app.close()` within the same 5-second bound as spans. An endpoint that answers 404, 405 or 501 on its metrics URL (the Nestrix standalone server ingests traces and logs only) gets one log line, and Nestrix stops exporting metrics; see [Export health](#export-health-getexportstatus), which also covers `nestrix.export.failures` and `nestrix.export.dropped`.

<!-- sample: metrics -->

```ts
import { Module } from "@nestjs/common";
import { NestrixModule } from "@nestrix-js/nestjs";

@Module({
  imports: [
    NestrixModule.forRoot({
      export: { otlp: { endpoint: "http://otel-collector:4318" } },
      // The default: the request histogram and runtime metrics. `false` records none.
      metrics: { runtime: true },
    }),
  ],
})
export class AppModule {}
```

## Errors: occurrences, expected exceptions, `recordError`

**One thrown error is one occurrence.** With method spans on, an error thrown in a service is recorded on the service's span, then on the controller's and on the server span as it travels up. The first record counts; the later ones on its way up carry `nestrix.exception.propagated = true` and stay in the trace view as context. One shared error object thrown from two sibling spans counts twice; an exception that was expected where it was first recorded does not hide the failure it causes; each BullMQ job attempt is matched on its own. The error list, the error groups, the dashboard and the MCP tools count the error once, embedded and on the standalone server. Two different errors in one trace stay two. A span holds at most one occurrence (its first exception that is neither propagated nor expected). Spans from SDKs that do not set the mark are handled too: a span is not counted when its direct child has an error with the same type, message and stack trace.

**Expected exceptions.** An exception that maps to a status below 500 (`NotFoundException`, `BadRequestException`, `ForbiddenException`...) is recorded and shown in the trace view, marked `nestrix.exception.expected = true`, but creates no error group and is not in the error list. Route error rates and SLOs are unchanged: they follow the response status. Change the rule with `errors.expected`:

<!-- sample: errors-expected -->

```ts
import { Module } from "@nestjs/common";
import { NestrixModule } from "@nestrix-js/nestjs";

class OutOfStockError extends Error {}

@Module({
  imports: [
    NestrixModule.forRoot({
      errors: {
        // Also expected: your own errors (subclasses too), by class, name or RegExp.
        expected: [OutOfStockError, "PaymentDeclinedError", /^Validation/],
        // or a function: (e) => (e instanceof ConflictException ? false : undefined)
        // or false: count every recorded exception, 4xx included
      },
    }),
  ],
})
export class AppModule {}
```

A failed job attempt, a job's or scheduled tick's own method and an uncaught exception are never expected. A bare class (`expected: NotFoundException`, not in an array) is rejected at startup. An exception counts only on a span with error status: with method spans on, `expected: false` brings a thrown 404 back as an occurrence on its method span; at level 1 the 404's server span has no error status.

**Has errors.** A trace's `error` is the root's outcome. `hasErrors` is wider: any span failed, for example a failed job or an error recorded on a child span of a request that answered 200. The request list marks such traces "errors inside" and filters on them (Errors: Has errors); the query API takes `traces?hasErrors=true`, and the MCP `find_traces` tool `hasErrors: true`.

**Reporting handled errors: `recordError(error, attributes?, options?)`.** Records `error` on the local root span of the current trace (the request's server span, the job's or scheduled tick's root, the RPC handler's span; the active span when that has ended; a short span named `recordError` outside any span), with `exception.escaped = false` and your attributes. It sets error status on that span unless the exception is expected (`{ fail: false }` keeps the status, `{ fail: true }` fails it anyway); on a request's span that counts as a failed request in route statistics. An error object is counted once per trace, so reporting one the interceptor or a method span already recorded adds no occurrence. It never throws and does nothing while Nestrix is disabled.

Middleware, and in some apps guards, throw where Nestrix does not see it ([What is traced](#what-is-traced)), and Nestrix registers no exception filter that catches anything (D-14). Report what only your filter sees from the filter:

<!-- sample: errors-filter -->

```ts
import {
  type ArgumentsHost,
  Catch,
  type ExceptionFilter,
  HttpException,
  Inject,
} from "@nestjs/common";
import { HttpAdapterHost } from "@nestjs/core";
import { recordError } from "@nestrix-js/nestjs";

@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  constructor(
    @Inject(HttpAdapterHost) private readonly host: HttpAdapterHost,
  ) {}

  catch(exception: unknown, args: ArgumentsHost): void {
    const status =
      exception instanceof HttpException ? exception.getStatus() : 500;
    // Nestrix may not have seen it (middleware, guards): report 5xx here.
    if (status >= 500)
      recordError(exception, { "app.error_code": "E_INTERNAL" });
    const response = args.switchToHttp().getResponse();
    this.host.httpAdapter.reply(response, { statusCode: status }, status);
  }
}
```

A job that catches and retries calls `recordError(error, { "job.id": String(job.id) })` in its `catch`; the error appears in the error groups under the job's trace.

## Custom spans

`Span` and `withSpan` are thin wrappers over `@opentelemetry/api`. Code that uses the OpenTelemetry API directly joins the same traces.

<!-- sample: spans -->

```ts
import { Injectable } from "@nestjs/common";
import { Span, withSpan } from "@nestrix-js/nestjs";

@Injectable()
export class BillingService {
  // The span is named "billing.reconcile". Without an argument it is "BillingService.reconcile".
  @Span("billing.reconcile")
  async reconcile(): Promise<number> {
    return 42;
  }

  async loadRates(): Promise<number[]> {
    return withSpan("load-rates", async (span) => {
      span.setAttribute("rates.source", "cache");
      return [1.1, 1.2];
    });
  }
}
```

`@Span(name?, options?)` wraps a method; the default name is `Class.method`. Other decorators on the same method (`@Get`, `@UseGuards`, `@SetMetadata`) keep working. `withSpan(name, fn, options?)` runs `fn` inside an active span and returns whatever `fn` returns.

- The span ends when the function returns or, if it returns a native promise, when that promise settles. A throw or rejection is recorded, sets error status, and is rethrown unchanged.
- Other thenables and Observables are returned untouched and their span ends when the function returns, so an Observable's span covers none of the stream.
- **The promise a traced method returns must be handled by its caller.** The caller gets a promise derived from the original one. If your method handles its own promise (`p.catch(log); return p`) and the caller ignores the return value, the derived promise's rejection is unhandled, and under Node's default `--unhandled-rejections=throw` the process exits where it would not have without the span. A method that returns a memoised promise returns a new promise object on each call.
- If the tracer itself fails, your function still runs exactly once.

## Mail and other outgoing channels

An HTTP-API mail provider (SES over HTTPS, SendGrid, Postmark, Resend) is already traced as an outbound call. SMTP is not: it is a raw TCP or TLS conversation, and nothing there is traced. Two options, both opt-in:

- **Name the class.** List the Nest provider that sends mail in `methods.include`, for example your own `MailService` or a mail module's service: `methods: { include: [MailService] }`. Every method of it then gets a span inside the request. This works on classes Nest instantiates as providers; a transport object a library builds internally is not one.
- **Wrap the send** in `withSpan('mail.send', ...)` and record only what you choose, here the transport name and the outcome:

<!-- sample: mail-send -->

```ts
import { Injectable } from "@nestjs/common";
import { withSpan } from "@nestrix-js/nestjs";

// Whatever sends your mail: nodemailer, a vendor SDK over SMTP, a queue.
interface MailTransport {
  readonly name: string;
  send(message: { to: string; subject: string; html: string }): Promise<void>;
}

@Injectable()
export class MailService {
  constructor(private readonly transport: MailTransport) {}

  async sendWelcome(to: string): Promise<void> {
    return withSpan("mail.send", async (span) => {
      // Only the transport and the outcome. No address, subject or content.
      span.setAttribute("mail.transport", this.transport.name);
      try {
        await this.transport.send({
          to,
          subject: "Welcome",
          html: "<p>Hi</p>",
        });
        span.setAttribute("mail.outcome", "sent");
      } catch (error) {
        span.setAttribute("mail.outcome", "failed");
        throw error; // withSpan records it and sets the error status
      }
    });
  }
}
```

Do not put the recipient, subject or body on the span: Nestrix records none of these by default and the example keeps it that way. A `net`/`tls`-level span for SMTP clients is not planned: those sockets carry the message itself, so a generic instrumentation could not tell what to leave out.

## Testing your app

`@nestrix-js/nestjs/testing` gives a test file the finished spans in memory: `createInMemorySpanCapture()` returns `{ spans(), findSpan(nameOrPredicate), reset(), shutdown() }`. Create it before the Nest app, call `shutdown()` after. The full guide, with Vitest and Jest examples, is [Testing your app](https://github.com/nestrix-js/nestrix/blob/main/docs-site/guide/testing.md).

## Logs

Nestrix patches nothing in Nest's logger. To put the trace and span id on your log lines, pass `NestrixLogger` (a `ConsoleLogger`) as the application logger:

<!-- sample: logs -->

```ts
import { NestFactory } from "@nestjs/core";
import { NestrixLogger } from "@nestrix-js/nestjs";
import { AppModule } from "./app.module.js";

export async function bootstrap(): Promise<void> {
  const app = await NestFactory.create(AppModule, {
    logger: new NestrixLogger(),
  });
  await app.listen(3000);
}
```

While a span is active, text lines end with ` trace_id=… span_id=…`, and in JSON mode (`new NestrixLogger({ json: true })`) each line gets `trace_id` and `span_id` fields. Outside a span the output is `ConsoleLogger`'s. For pino, winston or `nestjs-pino`, `getTraceIds()` returns `{ traceId, spanId }` of the active span, or `undefined`; use it in a `mixin` or format function.

Set `logs: { export: true }` to also send every `NestrixLogger` record (and every [`emitLog()`](#logs-from-your-own-logger) record) over OTLP/HTTP to `/v1/logs` of the configured endpoint (`OTEL_EXPORTER_OTLP_LOGS_ENDPOINT` is used as given once trace export is on; it does not turn export on by itself). Like metrics, this runs only when Nestrix owns the trace provider; see [One rule for every signal](#a-host-that-already-runs-an-opentelemetry-sdk). Records carry Nest's level as OpenTelemetry severity, the logger context as `nestrix.log.context`, and the active span's context. This needs two optional packages; without them Nestrix logs one line with the command and carries on:

```bash
npm install @opentelemetry/sdk-logs @opentelemetry/exporter-logs-otlp-http
```

If your app already registered a `LoggerProvider`, the records go to it and Nestrix registers nothing. With a host-owned tracer provider Nestrix registers no `LoggerProvider` at all and logs one line saying so. Records logged before the packages finish loading at startup are printed but not exported. A failure in correlation or export never changes what the log call prints or throws.

### Logs from your own logger

An app that keeps its own logger (a `ConsoleLogger` subclass with its own redaction, pino, winston) sends its lines through the same path with `emitLog({ level, message, context?, error?, attributes? })`. Nestrix still patches nothing: you call it from your logger's print path. A record goes where a `NestrixLogger` line goes, under the same rules: to `/v1/logs` with the active span's trace and span id when `logs.export` is on, and next to its trace in the dashboard while a recording span is active (`ui.logs`). The message is sent as given (a string as is, an `Error` as its message, anything else as JSON), cut to 8,192 characters. `level` is Nest's (`verbose`, `debug`, `log`, `warn`, `error`, `fatal`; anything else counts as `log`); `error` takes an `Error` or a stack string and is exported as `exception.stacktrace` (never kept in the dashboard); `attributes` are added to the exported record only, after Nestrix's built-in scrub rule: `http.request.header.*` / `http.response.header.*` attributes for `authorization`, `proxy-authorization`, `cookie` and `set-cookie` become `["REDACTED"]`, the listed query keys in `url.query` and `url.full` are `REDACTED`, and `url.full` loses its fragment and any `user:password@` (an attribute that cannot be read is left out; attributes that cannot be cleaned at all drop the record, counted). That is all it redacts: the message and the stack are sent as given, other attributes are not filtered, and the `redact` hook (which is for spans) does not run on log records. `emitLog` prints nothing and never throws. With Nestrix disabled (`enabled: false`, `NESTRIX_ENABLED=false`), or with neither log export nor the dashboard on, it returns after two reads and does not look at the record.

**Redact before you call it.** Nestrix sends exactly the message you pass, so pass the one your logger already redacted. A `ConsoleLogger` subclass masks the message, then hands it to `emitLog` and to `super`:

<!-- sample: logs-own-logger -->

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

<!-- sample: logs-pino -->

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

With the dashboard on, a `NestrixLogger` line (or an [`emitLog()`](#logs-from-your-own-logger) record) written while a recording span is active is also kept in the dashboard's store with its trace, and the trace view lists it beside the waterfall (click a line to select its span). This needs no package; `ui: { logs: false }` stops keeping lines (the logger still prints and the correlation ids are unchanged). Lines whose trace has no span yet are held apart, at most a tenth of `store.maxTraces` of them, oldest dropped first, so a burst of logs cannot push out real traces. What is kept: time, level, logger context and the message after the logger's own `redact` option, cut to 8,192 characters (no stack traces). At most 200 lines per trace; they count toward `store.maxBytes` and leave with their trace. Lines outside a span, or under a span that is not sampled, are not kept. The dashboard is not a log viewer: there is no search across lines. The standalone server does the same for log records sent to its `/v1/logs` (point `logs.export` at it). Log messages are free text, so the advice in [What the dashboard shows](#what-the-dashboard-shows) applies: use the logger's `redact` option for structured values you do not want shown, and do not log secrets.

## Privacy

By default Nestrix records no request or response bodies, no query bind parameters and no headers outside an allowlist.

- **Request headers recorded:** `content-type`, `content-length`, `x-request-id`. `user-agent` goes to `user_agent.original`.
- **Response headers recorded:** `content-type`, `content-length`.
- **Always `REDACTED`, even if you list them:** `authorization`, `proxy-authorization`, `cookie`, `set-cookie`.
- **Query values replaced by `REDACTED`** for these keys, case-insensitive: `AWSAccessKeyId`, `Signature`, `sig`, `X-Goog-Signature`, `token`, `access_token`, `refresh_token`, `id_token`, `api_key`, `apikey`, `key`, `password`, `passwd`, `secret`, `client_secret`, `code`, `state`, `session`, `sessionid`, `jwt`, `auth`, `authorization`.
- **Route parameter values replaced by `REDACTED`** in the server span's `url.path` for parameters with these names, case-insensitive: `token`, `access_token`, `refresh_token`, `id_token`, `api_key`, `apikey`, `password`, `passwd`, `secret`, `client_secret`, `signature`, `sig`, `jwt`, `session`, `sessionid`. A request to `/invitations/abc123` on the route `/invitations/:token` records `url.path` `/invitations/REDACTED`. Which route a request had is known only when the response closes, so `url.path` is written then, never at span start (a sampler or span processor of your own SDK sees no `url.path`). With the default `http.recordPath: 'raw'`:
  - **A route matched** (the handler ran, a guard or pipe rejected, or a version or host filter declined after the route was tried): the raw path with listed parameters `REDACTED`. When the path and its route cannot be lined up segment by segment (a wildcard, an optional, quoted or regular-expression parameter), the route template is recorded instead.
  - **No route, status below 400** (served outside the Nest router: `ServeStaticModule`, `express.static`, a raw adapter route) **or 404** (nothing matched, including Fastify with header or media-type versioning and no accepted version, where Nest reports no route): the raw path, since no parameter is known.
  - **No route, any other status from 400, or no response** (answered before routing: a malformed JSON body's 400, a middleware's 401, a 413, a throwing middleware, a client that went away first): no `url.path`, since the path may belong to a route with a listed parameter.
  - **Not covered in raw mode:** a middleware that runs before the router and answers 2xx or 3xx itself (a redirect, say) on a path that carries a token keeps the raw path. Use `http.recordPath: 'template'` to cover it.
  - With `http.recordPath: 'template'`, `url.path` is the route template whenever a route matched, and absent otherwise.
- `url.full` on outgoing requests has credentials removed and the same query keys redacted. Path segments of outgoing URLs are kept unless `http.redactOutgoingPath` covers them.

`http.requestHeaders`, `http.responseHeaders`, `http.redactQueryKeys` and `http.redactPathParams` add to these lists.

Before a span is exported or stored, Nestrix's own redaction runs on its attributes **and on the attributes of each of its events** (an exception event from `recordError(error, attributes)`, an event your code adds with `span.addEvent`, an event from another instrumentation), including spans from other instrumentations: `url.query` and the query of `url.full` lose the values of the listed keys, `url.full` loses its fragment and any `user:password@`, and `http.request.header.*` / `http.response.header.*` attributes for the always-redacted headers become `["REDACTED"]`. The same rule runs on the attributes of each of a span's links before the Nestrix-owned exporter sends them (links are not given to the `redact` hook; the dashboard keeps only link ids), and on the `attributes` of an `emitLog` record before it is exported ([Logs](#logs)). If an attribute cannot be read safely it is removed; if an event's or link's attributes cannot be read at all they are emptied, and a span or log record that cannot be cleaned is dropped. Other header attributes set by your code or another instrumentation are kept as they are; the allowlist decides only which headers Nestrix itself records.

Key-based redaction cannot clean free text. Exception messages and status messages are stored as they are. Use `redact` for those.

### The `redact` hook

`redact(span)` is called for every span Nestrix exports, after Nestrix's own redaction. It receives an editable copy: `name`, `kind`, `attributes`, `events` (each with editable `attributes`) and `status` (`code`, `message`). `name` and `kind` are read-only: edits to them are discarded, and to hide a span you drop it. Return `false` to drop the span; return nothing (or anything else) to keep it with your edits. Links and their attributes are not exposed; to keep them out, drop the span.

<!-- sample: redact -->

```ts
import { Module } from "@nestjs/common";
import { NestrixModule } from "@nestrix-js/nestjs";

@Module({
  imports: [
    NestrixModule.forRoot({
      redact: (span) => {
        // Drop a span altogether.
        if (span.name === "GET /internal/debug") return false;

        // Rewrite or delete attributes.
        delete span.attributes["url.query"];

        // Exception messages are stored as they are; rewrite them here.
        for (const event of span.events) {
          if (typeof event.attributes["exception.message"] === "string") {
            event.attributes["exception.message"] = "REDACTED";
          }
        }

        // The status message often repeats the exception message.
        delete span.status.message;
      },
    }),
  ],
})
export class AppModule {}
```

Rules:

- **It must be synchronous.** A hook that returns a promise drops the span and counts a failure.
- A hook that throws drops the span (fail closed) and counts a failure.
- It runs when a batch is exported, on the batch timer, not in the request. So spans wait **unredacted** in the in-memory queue until their batch is exported. For the dashboard's store it runs shortly after each span ends, also outside the request.
- **It is not applied to what your exporters send when your app owns the SDK.** Then your own exporters send the spans, and Nestrix cannot redact what they send. It still applies to the copy the dashboard stores.

## Shutdown and flushing

Buffered spans are flushed when the Nest application closes: `app.close()` flushes. On `SIGTERM` and `SIGINT` Nest closes the app only if you call `app.enableShutdownHooks()`, so call it if you rely on signals (containers, Kubernetes).

<!-- sample: shutdown -->

```ts
import { NestFactory } from "@nestjs/core";
import { AppModule } from "./app.module.js";

export async function bootstrap(): Promise<void> {
  const app = await NestFactory.create(AppModule);
  // Needed only so SIGTERM and SIGINT close the app, which flushes buffered spans.
  // app.close() flushes without it.
  app.enableShutdownHooks();
  await app.listen(3000);
}
```

Shutdown is bounded: Nestrix waits at most 5 seconds for the collector. When several Nestrix apps run in one process (an e2e suite), they share one provider; closing the last one shuts it down and removes the OpenTelemetry globals Nestrix registered. A provider your app owns is never flushed or shut down by Nestrix.

## Export health: `getExportStatus()`

When Nestrix owns the OpenTelemetry provider and exports, it tells you when telemetry is not getting through: the backend is down, the ingest key was revoked, the server is rate limiting, or the bounded queue is dropping spans. Requests are never slowed or failed by it; this is about knowing.

**Log lines**, through Nest's `Logger` with the context `Nestrix`: one warning when exports of a signal (spans, log records, metrics) start failing, with the reason, one more if the reason changes during the same outage, and one line when exports succeed again. Never one per batch. For example:

```text
WARN [Nestrix] Exports of spans to the OTLP endpoint are failing (unauthorized, HTTP 401: the endpoint refused the credentials). ...
LOG  [Nestrix] Exporting spans to the OTLP endpoint works again, after 12 failed exports; 0 spans were dropped from the queue meanwhile.
```

The warning comes when the first export after the outage gives up, which is after the exporter's own retries: within `export.queue.scheduledDelayMillis` (5 s) plus `export.otlp.timeoutMillis` (10 s) for spans, and the metric export interval plus the timeout for metrics.

**A full queue.** Spans can also be lost while every export succeeds: they end faster than the endpoint takes them, and the queue fills. Nestrix then logs one warning, and one line with the count at the first export after a minute without a drop. A trace that loses spans this way is marked on the next of its spans that is exported (`nestrix.trace.spans_dropped` and `nestrix.trace.spans_dropped.queue_full`), and the trace page then says how many are missing. A trace whose other spans had all left already, or that was lost whole, has no span to carry the mark.

```text
WARN [Nestrix] The export queue is full and dropping spans (1904 so far): they come faster than the OTLP endpoint takes them. ...
LOG  [Nestrix] The export queue stopped dropping spans; 1904 were dropped.
```

**Sizing the export queue.** Spans leave in batches of `export.queue.maxExportBatchSize` (512), up to four at a time while exports succeed, so at most four batches per round trip: about 6,800 spans a second at 300 ms, 40,000 at 50 ms. What comes faster waits in a queue of `export.queue.maxQueueSize` (2,048), and what does not fit is dropped. Compare that with requests per second × spans per request, where each method is a span.

- **Higher all the time:** raise `maxExportBatchSize`, which raises the rate, and `maxQueueSize` to at least four times it. Or record less, with `sampleRate`, `methods.minDurationMs` or `methods.exclude`.
- **Higher only in bursts:** raise `maxQueueSize` alone, to the difference × the length of the burst in seconds, plus one batch. Queued spans are held in memory.
- **The endpoint is far away, or must not lose anything while it is down:** put an OpenTelemetry Collector next to the app. It is close, so it answers fast, and it can keep a queue on disk ([how](https://github.com/nestrix-js/nestrix/blob/main/docs-site/guide/production.md#a-collector-next-to-the-app)).

After an export fails, one batch is sent at a time until one succeeds, so an outage costs a bounded amount of memory: the queue and the batches already on the network. Log records are sent the same way, with the same default sizes; `export.queue` does not change theirs.

**`getExportStatus()`** returns a frozen snapshot, per signal (`traces`, `logs`, `metrics`): `state` (`inactive`, `pending`, `ok`, `failing`, `stopped`), `lastSuccessAt` and `lastFailureAt` (milliseconds since the epoch, or `null`), `lastFailure` (`{ reason, httpStatus }`), `consecutiveFailures`, `failures` (totals by reason) `dropped` (spans or log records dropped before export) and `dropping` (`true` when the full queue dropped some within the last minute, also while `state` is `ok`), plus `degraded` (`true` when a signal Nestrix exports is `failing`, `stopped` or `dropping`). Reasons: `unreachable`, `unauthorized` (401, 403), `rate_limited` (429), `server_error` (5xx), `timeout`, `not_supported` (404, 405, 501) and `other`. It is cheap (no I/O) and never throws. With Nestrix disabled, export off, or your own OpenTelemetry SDK owning the signal, every signal is `inactive`: Nestrix does not read a host's exporters.

Use it in a readiness or health endpoint as a detail, **degraded, not down**: an observability outage should never make an orchestrator restart your app or take it out of the load balancer.

<!-- sample: export-status -->

```ts
import { Controller, Get } from "@nestjs/common";
import { getExportStatus } from "@nestrix-js/nestjs";

@Controller("health")
export class HealthController {
  // Readiness: your own checks decide it. Telemetry is reported, never a reason to fail it,
  // so an observability outage cannot get your pods restarted or taken out of the load balancer.
  @Get("ready")
  ready() {
    const telemetry = getExportStatus();
    return {
      status: "ok",
      telemetry: telemetry.degraded ? "degraded" : "ok",
      traces: telemetry.traces.state,
      lastTraceFailure: telemetry.traces.lastFailure,
      droppedSpans: telemetry.traces.dropped,
    };
  }
}
```

**Metrics.** The same counts are reported as two observable counters, `nestrix.export.failures` (attributes `signal`, `reason`) and `nestrix.export.dropped` (attribute `signal`), on the registered `MeterProvider`, so a Prometheus bridge or your own `MeterProvider` can alert on them. They exist only while Nestrix owns the trace export. When the metric export itself fails, its own failures are sent with the next export that succeeds; they cause no extra export.

**A callback per failed export: `export.onFailure`.** To count failed exports in metrics of your own (a `prom-client` registry, for example) without polling `getExportStatus()`, pass `export.onFailure`. It is called once per failed export, after the exporter's own retries, so exactly as often as the `failures` total of that signal goes up, for traces, logs and metrics alike, including the 404 that stops metric export. It receives a frozen object: `signal`, `reason` and `httpStatus` as in `lastFailure`, and `error`, the exporter's own error when it gave one (it can include the endpoint's response text, so log it with care). It is not called for a successful export or for spans dropped from the full queue (read `dropped` for those).

<!-- sample: export-failure-counter -->

```ts
import { Module } from "@nestjs/common";
import { Counter } from "prom-client";
import { NestrixModule } from "@nestrix-js/nestjs";

const failedExports = new Counter({
  name: "telemetry_export_failures_total",
  help: "Telemetry exports that failed after the exporter's retries",
  labelNames: ["signal", "reason"],
});

@Module({
  imports: [
    NestrixModule.forRoot({
      export: {
        // Called once per failed export, on the exporter's timer: keep it synchronous and cheap.
        onFailure: ({ signal, reason }) =>
          failedExports.inc({ signal, reason }),
      },
    }),
  ],
})
export class AppModule {}
```

The callback runs on the exporter's timer, never in a request. Keep it synchronous: Nestrix does not wait for a returned promise. A callback that throws, or whose promise rejects, changes nothing about the export or your app; the failure is counted and logged once, like Nestrix's own faults. It works the same with `forRoot` and `forRootAsync`. With your own OpenTelemetry SDK owning the provider it is never called, because Nestrix does not see your exporters' results; with several Nestrix modules in one process, the one that set up the export (the first) is the one whose callback runs.

**An endpoint that does not accept metrics.** When the metrics URL answers 404, 405 or 501 (the Nestrix standalone server, Jaeger), Nestrix logs one line and stops exporting metrics until the app restarts; traces and logs carry on. `getExportStatus().metrics.state` is then `stopped`.

## Supported versions

| | |
|---|---|
| Node.js | 26.13 and later |
| NestJS | 12 |
| `@nestjs/platform-express`, `@nestjs/platform-fastify` | from 12.0.0 |
| `@nestjs/platform-node` | from 12.3.2 (12.3.0 and 12.3.1 lose the request context after JSON body parsing) |
| OpenTelemetry JS | SDK 3 only |

Notes:

- Header versioning with two versions of one route does not boot on Fastify with Nest 12.0.0. That is Nest itself, not Nestrix.
- An app with no HTTP adapter (a pure microservice) boots; it has no HTTP spans and no dashboard, and its message handlers are traced ([Microservices](#microservices)).
- Under `@nestjs/testing`, HTTP spans work. Method spans need Nest 12.7 or later ([Method spans](#method-spans-level-2)).
- The full matrix, with the test or CI job behind each row, is in [docs/compatibility.md](https://github.com/nestrix-js/nestrix/blob/main/docs/compatibility.md); when upgrading, read [docs/upgrading.md](https://github.com/nestrix-js/nestrix/blob/main/docs/upgrading.md).
- Library spans were tested against `pg` 8.23, `mysql2` 3.25, `ioredis` 6.0 and BullMQ 6.9 with `bullmqTelemetry()` (and with `bullmq-otel` 2.0 built on first use), and microservices against `@nestjs/microservices` 12.4.

## Stability

From 1.0, semantic versioning covers the exports of `@nestrix-js/nestjs`, the option names and their defaults, and the environment variables documented above. It does not cover the dashboard's query API (`/_nestrix/api/v1`) or the `@nestrix-js/protocol` types: they are internal to the bundled UI, which ships at the same version as the package. The names of the runtime metrics and the default set of traced classes may change in a minor release.

## OpenTelemetry SDK 3 only

Nestrix supports OpenTelemetry JS SDK 3 and `@opentelemetry/api` 1.10. SDK 2 hosts must upgrade first.

Its `@opentelemetry/api` peer range is `>=1.10.0 <1.11.0`. A host on `@opentelemetry/api` 1.9.x makes npm stop with `ERESOLVE`:

```text
npm error ERESOLVE unable to resolve dependency tree
npm error peer @opentelemetry/api@">=1.10.0 <1.11.0" from @nestrix-js/nestjs
```

Upgrade the host's OpenTelemetry packages to SDK 3 and API 1.10. Do not work around it with `--legacy-peer-deps` or `--force`: a second API copy fails silently in both directions, because a copy of another minor version can neither read nor write the global the first one registered, so spans are recorded nowhere. pnpm only prints a warning for the same mismatch; the problem is the same.

## Using it next to other tools

**One hook-based APM per process.** Nest's request hook is a single slot with no getter, so two tools that install it replace each other. Nestrix can only notice one case: a route-triggered hook that another tool set before Nestrix installed its own (or replaced later). It then logs a message at log level, not warning level. A tool that set only the request hook goes unnoticed. Other tools that use only the OpenTelemetry API or diagnostics channels are fine.

**Sentry.** Nestrix and Sentry run side by side, but with Sentry's defaults `@sentry/node` registers no OpenTelemetry provider, so each of the two starts its own trace: a request has two traces, and an outgoing call carries both Nestrix's `traceparent` and Sentry's `sentry-trace` and `baggage` headers on different trace ids. Sentry does not continue an incoming `traceparent`.

If you want one trace (tested in the phase 0 spike, with Express, an ESM host and `@sentry/node` 11.11; not tested in this package): `Sentry.init({ dsn, defaultIntegrations: false, integrations: [Sentry.openTelemetryIntegration()] })`, after Nestrix has registered its provider. The cost is that Sentry loses its default integrations (uncaught exception and unhandled rejection capture, `linkedErrors`, `dedupe`, `contextLines`, `localVariables`, breadcrumbs and others), so you must add back the ones you need. With `openTelemetryIntegration()` and Sentry's default integrations, you still get two traces. Setting `enableOpenTelemetrySetup: true` is not supported: Nestrix's context does not survive Sentry's Express instrumentation there.

Sentry's transport does not mark its requests as untraced, so an error event sent from inside a failing request would become a child span carrying `traceparent`. Add your Sentry ingest host to `ignore.outgoing` (see the `ignore` sample above). Requests Sentry makes outside a request are skipped already, because they have no parent span.

**Other OpenTelemetry instrumentations.** Upstream `@opentelemetry/instrumentation-*` packages (Kafka, AMQP, MongoDB, gRPC) use the same API and join the same traces. You set them up as their documentation says; Nestrix neither manages nor requires their loader flags.

## CommonJS apps

A CommonJS Nest 12 app loads `@nestrix-js/nestjs` with `require()` (Node's `require(esm)`), and the package has no top-level `await` so that works. Things to know:

- **Jest** needs `node --experimental-vm-modules node_modules/jest/bin/jest.js`, and then loads ESM packages. Without it, Jest fails with `Must use import to load ES Module`. Vitest works unchanged.
- **AWS Lambda** disables `require(esm)` on its Node 20, 22 and 24 runtimes; set `NODE_OPTIONS=--experimental-require-module`.
- **Upstream instrumentations must be constructed after `NestFactory.create`.** In a CommonJS app where Nestrix owns the provider, an `@opentelemetry/instrumentation-*` instance constructed before Nestrix registers takes its tracer too early and produces no spans. Construct it after `NestFactory.create`, or own the tracer provider yourself.

<!-- sample: cjs -->

```ts
import { NestFactory } from "@nestjs/core";
import { AppModule } from "./app.module.js";

export async function bootstrap(): Promise<void> {
  const app = await NestFactory.create(AppModule);
  // In a CommonJS app, construct upstream instrumentations (for example
  // new KafkaJsInstrumentation()) here, after NestFactory.create and before listen.
  await app.listen(3000);
}
```

- **Tracers taken at module top level stay no-ops.** In a CommonJS host, `trace.getTracer()` called while a module loads returns a tracer that never records when Nestrix, being ESM, registers the provider later. Call `trace.getTracer()` when you need it, inside the function that creates the span.

## Install size and startup cost

Measured by the repository's `benchmarks/` workspace on an Apple Silicon Mac (darwin-arm64), Node v26.13.0, npm 11.20.0, against `examples/express-esm`. Numbers are medians and will differ on your machine; the commands are in `benchmarks/README.md`.

- **Install size.** At 0.14.0 the packed `@nestrix-js/nestjs` tarball is 490 kB (2.0 MB unpacked in 326 files; `npm pack --dry-run`). The total installed size was measured on 2026-11-11: installed with `npm install --omit=dev` into a fresh directory, a Nest host stack (`@nestjs/common`, `core`, `platform-express`, `reflect-metadata`, `rxjs`) was 21.1 MB, and adding `@nestrix-js/nestjs` brought it to 40.9 MB: **19.8 MB added**. That includes `@opentelemetry/api`, the peer dependency, which a host without OpenTelemetry has to install anyway (1.9 MB). The largest single item is `@opentelemetry/semantic-conventions` at 9.6 MB; the rest is the OpenTelemetry SDK packages. Sizes are disk blocks (`du -sk`). The dashboard adds `@nestrix-js/ui`: a 354 kB tarball and 1.1 MB unpacked at 0.14.0, with no dependencies of its own.
- **Startup.** Time from process spawn to the first `200` on `GET /hello`, 15 fresh processes per configuration: 268.8 ms uninstrumented, 318.8 ms with Nestrix exporting to a local OTLP endpoint (**about 50 ms added**), 320.3 ms with Nestrix and no endpoint (51.5 ms added). Export is asynchronous, so a slow or absent collector does not delay startup. Those runs loaded the OTLP exporter at startup; it is now loaded only when export is on. Measured again that way (20 fresh processes, export off, a later run on the same machine): 246.1 ms uninstrumented, 278.8 ms with Nestrix and the dashboard off (**32.7 ms added**; 295.2 ms, 49.1 ms added, when the exporter is loaded eagerly as before), and 282.9 ms with the dashboard on (36.8 ms added). Idle heap is 1.1 MB lower than when the exporter was loaded at startup (export is off in both configurations).
- **Exporter outage.** Ten minutes at 3,000 requests/s with the OTLP endpoint refusing connections, and again with it accepting requests and never answering: retained heap stayed flat (slope 0.01 and 0.03 MB/min, about 2 MB above a healthy run, which is the queue), and at most two collector connections were open at once (measured with one export at a time; since 0.14 up to four run in parallel until the first one fails, and a 100-second probe stayed as flat). Spans beyond the queue are dropped and counted, not buffered.

## Cost of a request

CPU added to one request of a Nest app, all threads, in microseconds, when every request is recorded and sent gzipped to a collector. Same machine as above, Express, 8 callers at once, median of 3 runs (`bench:request-cost`):

| Request | Without | Nestrix adds | With `methods: 'entry'` | OpenTelemetry's auto-instrumentation adds |
| --- | --- | --- | --- | --- |
| 1 method call, nothing else | 24 | 12 | 9 | 37 |
| 9 method calls, nothing else | 24 | 30 | 9 | 37 (no spans for methods) |
| 30 method calls and 8 `pg` queries | 37 | 128 | 44 | not measured |
| The same, at `sampleRate: 0.1` | 38 | 48 | not measured | not measured |

At 100 requests per second, 30 µs is 0.3% of one CPU core. The app has `instrument: NestrixInstrument`, no OpenTelemetry SDK of its own and no message handlers. Otherwise Nestrix needs a global interceptor, and Nest runs a request through its interceptor chain once an app has any: about 7 µs more, unless your own interceptors cost that already.

What costs is the number of spans. To pay less, make spans only where work starts ([`methods: 'entry'`](#only-the-start-of-work)): in a business API that took 29 to 44% off what Nestrix adds. Then lower [`sampleRate`](#sampling-keep-errors-and-slow-requests), which spares the server more than the app (failed and slow requests are still kept).

## Licence

[Apache-2.0](../../LICENSE)
