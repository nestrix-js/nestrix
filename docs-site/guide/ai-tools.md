# Set up with an AI tool

Claude Code, Cursor and other coding assistants can add Nestrix to your app, and read these docs without a browser. This page has the prompt to paste and the files to point them at.

## Let it do the set-up

Paste this into your assistant, in your project:

```text
Add Nestrix to this NestJS app. Follow
https://nestrix-js.github.io/nestrix/guide/getting-started.md exactly:

1. Check that the app uses NestJS 12 and Node.js 26.13 or later. If not, stop and tell me.
2. If @nestjs/observe is set up, remove it from package.json, app.module.ts and main.ts first.
3. Install @nestrix-js/nestjs, @nestrix-js/ui and @opentelemetry/api@~1.10.0.
4. Import NestrixModule.forRoot({ serviceName }) in the root module, before modules that
   register global interceptors.
5. Pass instrument: NestrixInstrument to NestFactory.create in main.ts.
6. Start the app, send it one request, and show me the "Nestrix dashboard:" line of its log.

Do not set ui.enabled and do not turn on export: the defaults are right for development.
```

## Docs it can read

| File | What it is |
|---|---|
| [`llms.txt`](https://nestrix-js.github.io/nestrix/llms.txt) | Every page with one line on what it answers. Start here |
| A page's address with `.md` at the end | That page as Markdown, such as [`guide/levels.md`](https://nestrix-js.github.io/nestrix/guide/levels.md) |
| [`REFERENCE.md`](https://github.com/nestrix-js/nestrix/blob/main/packages/nestjs/REFERENCE.md) | Every option and behaviour of `@nestrix-js/nestjs`, in one file |

To have it look there by itself, add a line to your project's `AGENTS.md` or `CLAUDE.md`:

```md
Tracing is Nestrix. Its docs: https://nestrix-js.github.io/nestrix/llms.txt
```

## Let it read your traces

The [MCP server](./mcp) gives the assistant your running app: ask "why is `GET /orders` slow?" and it reads the traces to answer.
