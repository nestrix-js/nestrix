# @nestrix-js/nestjs

See what your NestJS app is doing: every request, the code and queries it ran, and where the time went. The dashboard runs inside your own app. No account, no extra server.

![One request in the Nestrix dashboard, with the time each service call and SQL query took](https://raw.githubusercontent.com/nestrix-js/nestrix/main/docs/images/trace.png)

## Quick start

**1. Install**

```bash
npm install @nestrix-js/nestjs @nestrix-js/ui @opentelemetry/api@~1.10.0
```

**2. Add the module** to `app.module.ts`, next to your own controllers and providers

<!-- sample: readme-module -->

```ts
import { Module } from "@nestjs/common";
import { NestrixModule } from "@nestrix-js/nestjs";

@Module({
  imports: [NestrixModule.forRoot({ serviceName: "my-api" })],
})
export class AppModule {}
```

**3. Turn on tracing for your own classes** in `main.ts`

<!-- sample: readme-main -->

```ts
import { NestFactory } from "@nestjs/core";
import { NestrixInstrument } from "@nestrix-js/nestjs";
import { AppModule } from "./app.module.js";

const app = await NestFactory.create(AppModule, {
  instrument: NestrixInstrument,
});
await app.listen(3000);
```

**4. Start your app** and open the link it logs

```text
Nestrix dashboard: http://localhost:3000/_nestrix/auth?token=...
```

Send your app a few requests and they show up. That's it.

> New Nest projects can come with another tracing tool already set up, such as `@nestjs/observe`. Remove it first: two of them in one app get in each other's way.

## What you see

- **Every request, step by step.** Which controller, service and SQL query ran, and how long each took.
- **Errors, grouped,** each with the request that caused it.
- **Slow routes and slow queries,** including the same query repeated in a loop (N+1).
- **Log lines next to the request** that wrote them, once you [use Nestrix's logger](https://github.com/nestrix-js/nestrix/blob/main/packages/nestjs/REFERENCE.md#logs).

HTTP requests in and out, your own classes, `pg` queries and Nest microservices are traced for you. `mysql2`, `ioredis` and BullMQ jobs [take a line or two of setup](https://github.com/nestrix-js/nestrix/blob/main/packages/nestjs/REFERENCE.md#what-is-traced).

## Is it safe?

- **Closed by default.** The dashboard opens only on your own machine, in development. In production it stays off until you turn it on with a token.
- **Private by default.** It doesn't record request or response bodies, or the values passed to your queries. Passwords and tokens in headers and URLs are redacted. [What is recorded](https://github.com/nestrix-js/nestrix/blob/main/packages/nestjs/REFERENCE.md#privacy)
- **Nothing leaves your app** unless you give it somewhere to send to. The dashboard keeps recent requests in memory only.

## Use the dashboard in production

<!-- sample: readme-production -->

```ts
import { Module } from "@nestjs/common";
import { NestrixModule } from "@nestrix-js/nestjs";

@Module({
  imports: [
    NestrixModule.forRoot({
      serviceName: "my-api",
      ui: {
        enabled: true,
        auth: { token: process.env.NESTRIX_UI_TOKEN ?? "" },
      },
    }),
  ],
})
export class AppModule {}
```

Set `NESTRIX_UI_TOKEN` to a secret of at least 32 characters (`openssl rand -base64 32` makes one), then open `https://your-app/_nestrix/auth?token=<your token>`. You can also [use your own login check](https://github.com/nestrix-js/nestrix/blob/main/packages/nestjs/REFERENCE.md#production-ui--enabled-true-auth-).

Running several services or copies of your app? Send them all to the [standalone server](https://github.com/nestrix-js/nestrix/blob/main/apps/server/README.md).

## Send traces to Jaeger, Grafana, Datadog...

Nestrix uses OpenTelemetry, so any backend that accepts OTLP works. Set one variable:

```bash
OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318
```

## Common options

All are optional, and go in `NestrixModule.forRoot({ ... })`.

| Option | What it does |
|---|---|
| `serviceName` | The name shown for your app |
| `sampleRate` | The share of requests to export and list, from `0` to `1`. Failed requests are kept anyway |
| `ignore.paths` | Paths to skip, such as `["/health"]` |
| `integrations` | Turn database and cache tracing on or off |
| `ui` | Dashboard settings, or `false` to turn it off |
| `enabled` | `false` turns Nestrix off |

[All options](https://github.com/nestrix-js/nestrix/blob/main/packages/nestjs/REFERENCE.md#options)

## Requirements

- NestJS 12, on Express, Fastify or `@nestjs/platform-node`
- Node.js 26.13 or later
- If your app already uses OpenTelemetry: SDK 3 and `@opentelemetry/api` 1.10

Nestrix is pre-1.0, so the API can still change. [Upgrade notes](https://github.com/nestrix-js/nestrix/blob/main/docs/upgrading.md)

## Learn more

- [Guides](https://github.com/nestrix-js/nestrix/blob/main/docs-site/guide/getting-started.md): the dashboard, errors, production, testing
- [Full reference](https://github.com/nestrix-js/nestrix/blob/main/packages/nestjs/REFERENCE.md): every option and how each part behaves
- [Ask an AI assistant about your app](https://github.com/nestrix-js/nestrix/blob/main/packages/mcp/README.md) with the MCP server
- [Questions and bugs](https://github.com/nestrix-js/nestrix/issues)

## Licence

[Apache-2.0](https://github.com/nestrix-js/nestrix/blob/main/LICENSE)
