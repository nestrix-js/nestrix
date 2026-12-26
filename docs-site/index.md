---
layout: home
title: Tracing and a dashboard for NestJS
titleTemplate: Nestrix
hero:
  text: See what your NestJS app is doing
  tagline: Every request, the code and queries it ran, and where the time went. The dashboard runs inside your own app. No account, no extra server.
  actions:
    - theme: brand
      text: Get started
      link: /guide/getting-started
    - theme: alt
      text: Take the tour
      link: /guide/dashboard-tour
    - theme: alt
      text: GitHub
      link: https://github.com/nestrix-js/nestrix
features:
  - title: It says what to fix first
    details: Routes that fail, a query that runs in a loop, what got slower since the last release. In plain words, with a button to the place to look.
    link: /guide/dashboard-tour
    linkText: Dashboard tour
  - title: Two lines to set up
    details: One module and one option in main.ts. Your controllers, services, SQL queries, outgoing calls and jobs are then in every trace.
    link: /guide/getting-started
    linkText: Getting started
  - title: Your data stays with you
    details: Nothing leaves your app until you set an endpoint. Request bodies and query values are not recorded.
    link: /guide/security
    linkText: Security model
  - title: Works with what you have
    details: It speaks OpenTelemetry. Send the same traces to Jaeger, Grafana, Datadog or any OTLP backend.
    link: /guide/how-it-works
    linkText: How it works
  - title: One server for many services
    details: The standalone server keeps traces, logs and metrics of every service in PostgreSQL, with SLOs and alerts.
    link: /guide/standalone-server
    linkText: Standalone server
  - title: Your AI assistant can read it
    details: Ask Claude or Cursor why a route is slow. The MCP server gives it your traces to answer from.
    link: /guide/mcp
    linkText: MCP server
---

## One request, step by step

![The trace of one checkout: every method, query and outgoing call, with the time each took](../docs/images/trace-light.webp)

## Set it up

```bash
npm install @nestrix-js/nestjs @nestrix-js/ui @opentelemetry/api@~1.10.0
```

```ts
// app.module.ts
@Module({
  imports: [NestrixModule.forRoot({ serviceName: "my-api" })],
})
export class AppModule {}

// main.ts
const app = await NestFactory.create(AppModule, {
  instrument: NestrixInstrument,
});
```

Start the app and open the link it logs. It needs NestJS 12 and Node.js 26.13 or later, and it is pre-1.0: an option can still change, and [Upgrading](/reference/upgrading) says when one did.
