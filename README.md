# <picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/logo-dark.svg"><img src="docs/images/logo-light.svg" width="30" height="30" alt=""></picture> Nestrix

See what your NestJS app is doing: every request, the code and queries it ran, and where the time went. The dashboard runs inside your own app. No account, no extra server.

![One request in the Nestrix dashboard, with the time each service call and SQL query took](docs/images/trace.png)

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

- **Every request, step by step.** Which controller, service and SQL query ran, and how long each took.
- **Errors, grouped,** each with the request that caused it.
- **Slow routes and slow queries,** including the same query repeated in a loop (N+1).
- **Log lines next to the request** that wrote them, once you [use Nestrix's logger](packages/nestjs/REFERENCE.md#logs).

The dashboard is open only on your own machine until you [turn it on for production](packages/nestjs/README.md#use-the-dashboard-in-production). Request bodies and the values passed to your database queries are not recorded by default.

Already have Jaeger, Grafana, Datadog or another OpenTelemetry backend? [Send your traces there](packages/nestjs/README.md#send-traces-to-jaeger-grafana-datadog) instead, or as well.

## Packages

| | |
|---|---|
| [`@nestrix-js/nestjs`](packages/nestjs/README.md) | The module you add to your app. Start here |
| [`@nestrix-js/ui`](packages/ui/README.md) | The dashboard. Just install it |
| [`@nestrix-js/mcp`](packages/mcp/README.md) | Lets Claude, Cursor and other AI assistants read your traces |
| [Standalone server](apps/server/README.md) | One dashboard for several services or copies of an app |

## Requirements

NestJS 12 and Node.js 26.13 or later. Nestrix is pre-1.0, so the API can still change.

## Documentation

- [Getting started](docs-site/guide/getting-started.md) and the other [guides](docs-site/guide)
- [Full reference](packages/nestjs/REFERENCE.md): every option
- [Compatibility](docs/compatibility.md) and [upgrade notes](docs/upgrading.md)
- [Architecture](docs/architecture.md) and [decisions](docs/decisions.md), for contributors

## Contributing

Bug reports and pull requests are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) first: commits need a sign-off, and there is a clean-room rule about `@nestjs/observe`.

## Licence

[Apache-2.0](LICENSE)
