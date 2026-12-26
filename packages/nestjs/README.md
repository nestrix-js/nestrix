# <picture><source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/nestrix-js/nestrix/main/docs/images/logo-dark.svg"><img src="https://raw.githubusercontent.com/nestrix-js/nestrix/main/docs/images/logo-light.svg" width="30" height="30" alt=""></picture> @nestrix-js/nestjs

See what your NestJS app is doing: every request, the code and queries it ran, and where the time went. The dashboard runs inside your own app. No account, no extra server.

**[Documentation](https://nestrix-js.github.io/nestrix/)** | [Getting started](https://nestrix-js.github.io/nestrix/guide/getting-started) | [Dashboard tour](https://nestrix-js.github.io/nestrix/guide/dashboard-tour) | [llms.txt](https://nestrix-js.github.io/nestrix/llms.txt) for AI tools

<picture><source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/nestrix-js/nestrix/main/docs/images/overview-dark.webp"><img src="https://raw.githubusercontent.com/nestrix-js/nestrix/main/docs/images/overview-light.webp" alt="The Overview: a failing route, a repeated query and a slow route, then where the time goes"></picture>

## Quick start

New Nest projects can come with `@nestjs/observe` already set up. Remove it first, from `package.json`, `app.module.ts` and `main.ts`: two tracing tools in one app get in each other's way.

**1. Install**

```bash
npm install @nestrix-js/nestjs @nestrix-js/ui @opentelemetry/api@~1.10.0
```

Keep the `~1.10.0`: Nestrix needs that version.

**2. Add the module** to your `app.module.ts`

<!-- sample: readme-module -->

```ts
import { Module } from "@nestjs/common";
import { NestrixModule } from "@nestrix-js/nestjs";

@Module({
  imports: [NestrixModule.forRoot({ serviceName: "my-api" })],
  // ...your own controllers and providers
})
export class AppModule {}
```

**3. Add `instrument`** to your `main.ts`, so your own classes are traced too

<!-- sample: readme-main -->

```ts
import { NestFactory } from "@nestjs/core";
import { NestrixInstrument } from "@nestrix-js/nestjs";
import { AppModule } from "./app.module.js";

const app = await NestFactory.create(AppModule, {
  instrument: NestrixInstrument,
});
await app.listen(process.env.PORT ?? 3000);
```

**4. Start your app** and open the link it logs

```text
Nestrix dashboard: http://localhost:3000/_nestrix/auth?token=...
```

Send your app a few requests and they show up. That's it. (The log also says that OTLP export is off. That's normal: it means nothing is sent outside your app.)

## What you see

<picture><source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/nestrix-js/nestrix/main/docs/images/trace-dark.webp"><img src="https://raw.githubusercontent.com/nestrix-js/nestrix/main/docs/images/trace-light.webp" alt="The trace of one checkout: every method, query and outgoing call, with the time each took"></picture>

- **Every request, step by step.** Which controller, service and SQL query ran, and how long each took.
- **Errors, grouped,** each with the request that caused it.
- **Slow routes and slow queries,** including the same query repeated in a loop (N+1).
- **Log lines next to the request** that wrote them, once you [use Nestrix's logger](https://github.com/nestrix-js/nestrix/blob/main/packages/nestjs/REFERENCE.md#logs).

HTTP requests in and out, your own classes, `pg` queries and Nest microservices are traced for you. `mysql2`, `ioredis` and BullMQ jobs [take a line or two of setup](https://github.com/nestrix-js/nestrix/blob/main/packages/nestjs/REFERENCE.md#what-is-traced).

## Is it safe?

- **Closed by default.** The dashboard opens only on your own machine, in development. In production it stays off until you turn it on with a token.
- **Private by default.** It doesn't record request or response bodies, or the values passed to your database queries. Login headers, cookies and common secrets in query strings (`?token=`, `?password=`) are redacted. Error messages are stored as written. [What is recorded](https://github.com/nestrix-js/nestrix/blob/main/packages/nestjs/REFERENCE.md#privacy)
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
  // ...your own controllers and providers
})
export class AppModule {}
```

Set `NESTRIX_UI_TOKEN` to a secret of at least 32 characters (`openssl rand -hex 32` makes one), then open `https://your-app/_nestrix/auth?token=<your token>`. You can also [use your own login check](https://github.com/nestrix-js/nestrix/blob/main/packages/nestjs/REFERENCE.md#production-ui--enabled-true-auth-).

Running several services or copies of your app? Send them all to the [standalone server](https://github.com/nestrix-js/nestrix/blob/main/apps/server/README.md).

## Send traces to Jaeger, Grafana, Datadog...

Nestrix uses OpenTelemetry, the open standard for traces, so it works with any tool that accepts OTLP over HTTP. Set its address:

```bash
OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318
```

Hosted services usually need an API key too, in `OTEL_EXPORTER_OTLP_HEADERS`.

## Common options

All are optional, and go in `NestrixModule.forRoot({ ... })`.

| Option | What it does |
|---|---|
| `serviceName` | The name shown for your app |
| `sampleRate` | The share of requests to keep, from `0` to `1`. Failed requests are kept anyway |
| `ignore.paths` | Paths to skip, such as `["/health"]` |
| `integrations` | Turn database and cache tracing on or off |
| `ui` | Dashboard settings, or `false` to turn it off |
| `enabled` | `false` turns Nestrix off |

[All options](https://github.com/nestrix-js/nestrix/blob/main/packages/nestjs/REFERENCE.md#options)

## Requirements

- NestJS 12, on Express or Fastify (or `@nestjs/platform-node` from 12.3.2)
- Node.js 26.13 or later
- If your app already uses OpenTelemetry: its JS SDK 3 and `@opentelemetry/api` 1.10

Nestrix is pre-1.0, so the API can still change. [Upgrade notes](https://github.com/nestrix-js/nestrix/blob/main/docs/upgrading.md)

## Learn more

- [Guides](https://github.com/nestrix-js/nestrix/blob/main/docs-site/guide/getting-started.md): the dashboard, errors, production, testing
- [Full reference](https://github.com/nestrix-js/nestrix/blob/main/packages/nestjs/REFERENCE.md): every option and how each part behaves
- [Let an AI assistant such as Claude or Cursor read your traces](https://github.com/nestrix-js/nestrix/blob/main/packages/mcp/README.md)
- [Questions and bugs](https://github.com/nestrix-js/nestrix/issues)

## Licence

[Apache-2.0](https://github.com/nestrix-js/nestrix/blob/main/LICENSE)
