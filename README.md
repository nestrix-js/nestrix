# <picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/logo-dark.svg"><img src="docs/images/logo-light.svg" width="30" height="30" alt=""></picture> Nestrix

See what your NestJS app is doing: every request, the code and queries it ran, and where the time went. The dashboard runs inside your own app. No account, no extra server.

**[Documentation](https://nestrix-js.github.io/nestrix/)** | [Getting started](https://nestrix-js.github.io/nestrix/guide/getting-started) | [Dashboard tour](https://nestrix-js.github.io/nestrix/guide/dashboard-tour) | [llms.txt](https://nestrix-js.github.io/nestrix/llms.txt) for AI tools

<picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/overview-dark.webp"><img src="docs/images/overview-light.webp" alt="The Overview: a failing route, a repeated query and a slow route, then where the time goes"></picture>

## Quick start

New Nest projects can come with `@nestjs/observe` already set up. Remove it first, from `package.json`, `app.module.ts` and `main.ts`: two tracing tools in one app get in each other's way.

**1. Install**

```bash
npm install @nestrix-js/nestjs @nestrix-js/ui @opentelemetry/api@~1.10.0
```

Keep the `~1.10.0`: Nestrix needs that version.

**2. Add the module** to your `app.module.ts`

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

<picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/trace-dark.webp"><img src="docs/images/trace-light.webp" alt="The trace of one checkout: every method, query and outgoing call, with the time each took"></picture>

- **What to fix first,** in plain words: a route that fails, a query that runs in a loop, what got slower since the last release.
- **Every request, step by step.** Which controller, service and SQL query ran, and how long each took.
- **Errors, grouped,** each with the request that caused it.
- **Slow routes and slow queries,** including the same query repeated in a loop (N+1).
- **Log lines next to the request** that wrote them, once you [use Nestrix's logger](packages/nestjs/REFERENCE.md#logs).

The dashboard is open only on your own machine until you [turn it on for production](packages/nestjs/README.md#use-the-dashboard-in-production). Request bodies and the values passed to your database queries are not recorded by default.

Already have Jaeger, Grafana, Datadog or another OpenTelemetry backend? [Send your traces there](packages/nestjs/README.md#send-traces-to-jaeger-grafana-datadog) instead, or as well.

## How it works

```mermaid
flowchart LR
  subgraph app[Your NestJS app]
    N[Nestrix records each request] --> D[Dashboard at /_nestrix]
  end
  N -.->|if you set an endpoint| S[Nestrix server]
  N -.->|if you set an endpoint| O[Jaeger, Grafana, Datadog]
  S --> P[(PostgreSQL)]
```

Nothing leaves your app until you set an endpoint. Run the [standalone server](apps/server/README.md) when you have several services: it adds logs, metrics, SLOs and alerts. More in [How it works](https://nestrix-js.github.io/nestrix/guide/how-it-works).

## Packages

| Package | What it is |
|---|---|
| [`@nestrix-js/nestjs`](packages/nestjs/README.md) | The module you add to your app. Start here |
| [`@nestrix-js/ui`](packages/ui/README.md) | The dashboard. Just install it |
| [`@nestrix-js/mcp`](packages/mcp/README.md) | Lets Claude, Cursor and other AI assistants read your traces |
| [Standalone server](apps/server/README.md) | One dashboard for several services or copies of an app |

## Requirements

NestJS 12 and Node.js 26.13 or later. Nestrix is pre-1.0, so the API can still change.

## Documentation

- [The documentation site](https://nestrix-js.github.io/nestrix/), with every guide, a tour of the dashboard and the configuration reference
- [Set up with an AI tool](https://nestrix-js.github.io/nestrix/guide/ai-tools): a prompt to paste into Claude Code or Cursor
- [Full reference](packages/nestjs/REFERENCE.md): every option
- [Compatibility](docs/compatibility.md) and [upgrade notes](docs/upgrading.md)
- [Architecture](docs/architecture.md) and [decisions](docs/decisions.md), for contributors

## Contributing

Bug reports and pull requests are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) first: commits need a sign-off, and there is a clean-room rule about `@nestjs/observe`.

## Licence

[Apache-2.0](LICENSE)
