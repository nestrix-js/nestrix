# How it works

Nestrix records what each request does as a trace, and shows the traces in your own app, on a server you run, or in the tracing tool you already have. This page follows one request through it.

## From a request to a trace

A **trace** is one request (or job, or message) from start to end. It is made of **spans**: one for the request, and one for each piece of work inside it, with a start, a duration and what it did.

```mermaid
flowchart LR
  R[POST /orders] --> C[OrdersController.create]
  C --> S[OrdersService.create]
  S --> P[PaymentsClient.charge]
  S --> D[OrdersRepository.save]
  P --> H[POST payments.example.com]
  D --> Q[INSERT orders]
```

Each arrow is "called". You write none of it by hand: the module records the request and the outgoing call, [`instrument`](./levels#level-2-method-spans) in `main.ts` adds your own classes, and the [database spans](./levels#level-3-database-and-cache) come from the driver. The dashboard draws the same tree as a waterfall:

![The trace of one checkout: every method, query and outgoing call, with the time each took](../../docs/images/trace-light.webp)

## Where the spans go

Nestrix writes spans through the OpenTelemetry API, the open standard for traces. What happens next is your choice, and you can choose both.

```mermaid
flowchart LR
  subgraph app[Your NestJS app]
    N[Nestrix records spans] --> K[Secrets removed]
    K --> M[(Memory of this process)]
    M --> UI[Dashboard at /_nestrix]
  end
  K -->|OTLP over HTTP| S[Nestrix server]
  K -->|OTLP over HTTP| O[Jaeger, Grafana, Datadog]
  S --> PG[(PostgreSQL)]
```

| | Dashboard in your app | Nestrix server | Another OpenTelemetry tool |
|---|---|---|---|
| For | Development, or one instance | Several services or copies of an app | A tool you already pay for or run |
| To run | Nothing | One container and PostgreSQL | What that tool needs |
| Keeps | Recent traces, in memory (5,000 or 32 MiB) | Every trace it receives, for the retention you set | What that tool keeps |
| Also has | CPU profiler, runtime view | Logs, metrics, SLOs, alerts | |
| Set up | [Getting started](./getting-started) | [Standalone server](./standalone-server) | [Your first trace in Jaeger](./getting-started#your-first-trace-in-jaeger) |

Nothing leaves your app until you set an endpoint.

## Counted, or sampled

In production you may keep only a part of the traces, with [`sampleRate`](../reference/configuration). The dashboard in your app still counts every request:

```mermaid
flowchart LR
  A[Every request] --> B[Route and class statistics]
  A --> C{Sampled?}
  C -->|yes| D[Trace kept]
  C -->|no, but it failed| D
  C -->|no| E[No trace]
```

So request counts, error rates and percentiles are right at any sample rate, and a failed request keeps its trace. Every page says which of the two its numbers are: **counted before sampling** or **from sampled traces**. The Nestrix server sees only what the apps send: it scales its route counts back up by each app's sample rate, so there they are close, not exact. More in [Sampling notes](./dashboard#sampling-notes).

## What it does not do

- It does not change your app. Every hook catches its own errors, no provider is wrapped in a `Proxy`, and a request never waits for an export.
- It does not record request or response bodies, or the values passed to your queries. See [Privacy](../faq#privacy).
- It does not open its dashboard to others. In development it answers only on your machine; elsewhere it needs a token or your own check. See [Security model](./security).
