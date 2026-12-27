# benchmarks

Private workspace package. Performance and reliability numbers for `@nestrix-js/nestjs` (architecture §4.9). Plain ESM JavaScript, no build step. Run `pnpm build` at the repository root first: the app loads the built `express-esm` and `@nestrix-js/nestjs`.

```bash
pnpm --filter benchmarks run all        # everything, full length (about 45 minutes with the 10-minute outage runs)
pnpm --filter benchmarks run smoke      # everything, short (a few minutes); results get a -smoke suffix
pnpm --filter benchmarks run bench:throughput   # or bench:baseline | bench:sink | bench:unreachable | bench:blackhole | bench:upstream
pnpm --filter benchmarks run bench:request-cost # CPU per request of an app with many spans: off, on, sampled (about a minute)
pnpm --filter benchmarks run bench:startup
pnpm --filter benchmarks run bench:outage -- --duration=600
pnpm --filter benchmarks run bench:install-size
```

Every script takes `--flag=value` arguments (or `BENCH_<FLAG>` environment variables); the header of each file in `src/` lists them. Useful ones: `--duration`, `--runs`, `--connections`, `--configs=a,b`, and for the outage run `--duration` (seconds), `--sample`, `--settle`, `--rate`, `--variants`.

Results go to `results/<name>.json` (machine readable, with the raw runs and samples) and `results/<name>.md` (short summary). `all` also writes `results/summary.md`.

## What runs

- `src/app.mjs`: the app, one fresh process per run. Routes `GET /hello` and `GET /users/:id` come from `examples/express-esm`'s `AppModule`. Nestrix configurations add `GET /spans`, which creates three spans with `withSpan`; it exists so the export queue is exercised before HTTP server spans exist, and should stay after they do (it adds a known span rate).
- `src/sink.mjs`: the OTLP endpoint stand-in, a separate process. `sink` answers 200; `blackhole` accepts the request and never answers.
- Configurations: `baseline` (no Nestrix), `headless` (`ui: false`, no export) and `dashboard` (`ui: 'auto'` with `NODE_ENV=development`, no export), which differ only in the dashboard (P2-12; `results/dashboard.md`), `headless-eager` (headless plus an eager import of the OTLP exporter, the cost before P2-14), `noexport` (`forRoot()` with no endpoint and the default `ui: 'auto'`, so it has the dashboard on whenever `NODE_ENV` is unset or `development`), `sink`, `unreachable` (closed port), `blackhole`, `upstream` (OpenTelemetry's `auto-instrumentations-node`, loaded with `node --import .../register`).
- `upstream` is installed on first use into `node_modules/.cache/upstream` (network needed), not into the workspace: adding it to the workspace lockfile changed how `@nestjs/microservices` peers resolve in other packages.
- `src/request-cost-app.mjs` (`bench:request-cost`, D-132): `/work` makes 30 instrumented method calls and 8 queries through the real `pg` and `pg-pool`, whose client answers from memory; `/one` and `/nine` (`--path`) only call 1 and 9 methods, the kind of request other agents publish their cost for. `--configs=off,remote,upstream` compares with OpenTelemetry's auto-instrumentation. `--profile=<dir>` writes a CPU profile per configuration. Compare two versions by running it in two worktrees, one after the other. `results/request-cost-real-app.md` has the same comparison on a real app, by hand.
- Load: autocannon, in the parent process. Latency is recorded per response at 10 µs resolution (autocannon's own histogram rounds to milliseconds).
- CPU is the app's `process.cpuUsage()` over each route's run; RSS is read from `ps` outside the process.

## Dashboard (P2-12)

`pnpm --filter benchmarks run bench:store-bytes | bench:dashboard | bench:dashboard-memory | bench:dashboard-micro`. Each takes under a minute at its defaults, except `bench:dashboard`, which is about 75 s per pass; `results/dashboard.md` has the commands that produced its numbers. Run them one at a time on an otherwise idle machine. The dashboard UI is not open during these runs (its polling would add requests).

## Standalone server ingest memory (D-116)

`pnpm build`, then `pnpm --filter benchmarks run bench:ingest-memory -- --budget-mib=320 --max-body-mib=20 --concurrency=16` (Docker needed for the default `--sink=postgres`, which starts a throwaway `postgres:18-alpine`; `--sink=memory` needs nothing). Each profile runs in a fresh `src/ingest-memory-server.mjs` process: the server from `apps/server/dist` with the given budget, sampling `process.memoryUsage()` every 1 ms, RSS from a worker thread, memory right after each large `Buffer.concat`, and the peak the budget charged. `--external-port` sends load to a server started elsewhere, for example in a container with a memory limit (`results/ingest-memory.md` has the `docker run` line). About 1 to 3 minutes per run of six profiles.
