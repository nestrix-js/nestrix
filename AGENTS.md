# Nestrix

Instructions for AI coding agents working on this repository. This is the one shared file: `CLAUDE.md` imports it and adds only what is specific to Claude Code.

Open-source observability for NestJS 12+: Nest-aware OpenTelemetry tracing, with an optional dashboard served by the host application. Apache-2.0. Version 0.1.0 (first stable release, D-77).

**Current state:** all phases (0 to 16) are complete (every task in `docs/backlog/phase-16.md` is done). Phases 0 to 2 were approved by the owner (reports `docs/phase-0-report.md` to `phase-2-report.md`; the phase 0 questions are D-40 to D-51 in `docs/decisions.md`); phases 3 to 14 ran under delivery mode (reports `docs/phase-3-report.md` to `phase-14-report.md`; phases 15 and 16 have their backlog files and no separate report). Phase 8 added the MCP server and standalone API tokens, phase 9 the dashboard insights and logs next to the trace, phase 10 remote CPU profiling, phase 11 the Overview page. Phase 12 added the route detail page ("what changed", `GET api/v1/routes/explain`), phase 13 span limits per trace (`maxSpansPerTrace`, `NESTRIX_MAX_SPANS_PER_TRACE`, the omitted-spans banner; D-78), phase 14 a visual pass over every dashboard page on a shared kit (D-79), phase 15 the data behind the redesigned pages (previous-window changes, error states and release data, per-instance runtime in the standalone server; D-80), phase 16 the simpler dashboard (a section menu, an Overview that starts with what to fix, the list and the waterfall first; D-121). `@nestrix-js/nestjs`, `@nestrix-js/ui` and `@nestrix-js/mcp` are published under the `@nestrix-js` npm scope (D-71) and share one version; package versions in this tree: `0.13.0`. The standalone server image is on GHCR (`ghcr.io/nestrix-js/nestrix-server`). Issue #49 (the template-backend issue list) is finished: batch 2 (#17 logs, #18 metrics with the dashboard Metrics page, #19 alerts UI, #26 error triage, #27 attribute filters, #28 environments, #29 time ranges, #34 OIDC and roles, #43 and #30 tail sampling, #35 and #40 deploy files; D-100 to D-109), its external audit fixes (D-112) and #37, the comparison page (D-113), are on `main`. Schema changes follow the expand/contract policy (D-109, `pnpm check:old-writer`). Known limits left for later: an ingest-order column for late errors and long spans (D-103, D-107), and measuring multi-chunk ingest memory. Next: the optimisation pass (deferred benchmarks listed in the reports). When to go to 1.0 is the owner's call.

**Remote:** `github.com/nestrix-js/nestrix`, public since 2026-11-12, already configured (`docs/decisions.md`, "GitHub: what is set up"). There is nothing left to set up on GitHub before implementing.

## Read before working

| File | What it is |
|---|---|
| `docs/architecture.md` | What we are building and why. Canonical. |
| `docs/decisions.md` | Decisions already made, open questions, and what only the owner decides. |
| `docs/nest-hooks.md` | The NestJS 12 extension points the design rests on, per adapter. |
| `docs/research.md` | Facts verified against primary sources, with dates. |
| `docs/roadmap.md` | Phases and their acceptance criteria. |
| `docs/backlog/phase-16.md` | The latest task list (`phase-15.md` to `phase-9.md` before it; phases 12 to 14 hold the settled route-explain, span-limit and UI-kit designs with their "as built" notes). Earlier lists (`phase-1.md` to `phase-8.md`) hold their settled APIs and "as built" notes: `phase-2.md` the dashboard API, `phase-1.md` the headless API, and phase 3's the rules for every task. |
| `docs/ai/orchestration.md` | For the lead agent: which model does which work, how to brief and check subagents. |
| `docs/ai/owner-brief.md` | The owner's original brief. Background on intent; the decision log wins where they differ. |

NestJS 12, OpenTelemetry JS SDK 3, TypeScript 6 and Node 26 are newer than most training data. Where memory and these files disagree, trust the files; where it matters, check the live source (`docs/research.md` ends with how).

## Rules that are easy to break

1. **Instrumentation must never change the host application's behaviour.** Every hook, subscriber and wrapper body catches everything. A Nest request hook that throws fails the user's request; a diagnostics-channel subscriber that throws raises `uncaughtException`.
2. **Public Nest APIs only.** No `@nestjs/core/internal`, no patching Nest internals, no global exception filter, no second Nest application.
3. **No `Proxy` around provider instances.** Method wrappers copy reflect-metadata, own properties, `name` and `length`, or a method-level guard silently stops applying.
4. **ESM-only, and no top-level `await`** in anything a published entry point imports. CommonJS Nest 12 apps load the package with `require()`, which fails on top-level `await`.
5. **Instrumentation code imports `@opentelemetry/api` only.** SDK packages are touched in the setup code alone.
6. **The dashboard is closed unless something positive opens it,** and its API never emits CORS headers. The rules are in `docs/architecture.md` §4.7; each has a test.
7. **No request or response bodies, no bind parameters, no headers outside the allowlist** are recorded by default.
8. **Clean room.** Do not open, fetch, install or run `@nestjs/observe` at any version after 0.3.20, and do not benchmark against it. Its licence forbids using it to build a substitute.
9. **Versions come from the registry, not from memory.** `npm view <pkg> version`.
10. **A runtime dependency in a published package is an owner decision.** The budget is in `docs/architecture.md` §4.5.

## Working agreement

- Take tasks from the backlog in dependency order. Update the status table when a task starts and when it ends.
- **Delivery mode (owner, 2026-11-11): finish and ship first, optimise later.** Acceptance criteria are the minimum that shows a feature works: a functional test or an end-to-end check, run locally. Benchmarks, soak runs, performance targets and polish are deferred to a later optimisation pass and listed in the phase report as deferred, not failed. Test runs stay under about two minutes.
- A task is done when its local checks (`pnpm verify`, or the affected package's tests plus lint and typecheck) have been run and their output read. CI does not have to pass before moving on. If something fails, say so with the output. Do not weaken a check to make it pass.
- A mechanism marked **(spike)** in the docs is unproven. Do not build on it until its spike has a result.
- The READMEs are for someone seeing Nestrix for the first time: keep them short and plain. Options, limits and measurements go in `packages/nestjs/REFERENCE.md`.
- When work contradicts a doc, fix the doc in the same change. Stale docs are worse here than usual, because agents start from them.
- **Git flow:** each task is built in its own local git worktree on its own branch, committed with `git commit -s` (DCO sign-off, no co-author trailer), checked locally, then merged into local `main`. When a batch of tasks (or the phase) is done and `main` passes locally, push `main` to `origin main`. Never force-push. Publishing to npm, creating releases, setting `NPM_PUBLISH_ENABLED` and making the repository public stay separate, explicit owner requests.
- Phase gates no longer stop the session: write the phase report and carry on to the next phase. Decisions the owner used to make (open questions, runtime dependencies within the §4.5 budget) are taken by the lead agent with the conservative option and recorded in `docs/decisions.md`. The rules in "Rules that are easy to break" still apply in full; they are product correctness, security and licensing rules, not acceptance criteria.

## Splitting work across agents

A lead agent takes tasks from the backlog and hands bounded pieces to cheaper agents: mechanical work to the smallest model, implementation against a written spec to a mid-tier model, and spikes and correctness-critical code to the strongest model in ordinary use. The most expensive model is a last resort. `docs/ai/orchestration.md` has the rules, the brief template and what must be independently reviewed. Tool-specific setup, such as Claude Code's subagent definitions, lives in that tool's own file (`CLAUDE.md`).

## Commands

```bash
pnpm install        # install the workspace
pnpm build          # pnpm -r --if-present build: each package's own build script
pnpm test           # vitest run --passWithNoTests; every workspace dir with a package.json is a Vitest project
pnpm lint           # biome check . (lint and format; Markdown is not checked)
pnpm typecheck      # tsc -b --noEmit over the references in the root tsconfig.json
pnpm check:packages # publint + attw --pack --profile esm-only on each published package (their check:package script)
pnpm check:tla      # scripts/check-no-tla.mjs: require() every published entry and every built file from CommonJS and fail on a top-level await (ERR_REQUIRE_ASYNC_MODULE); needs `pnpm build` first
pnpm verify         # build, check:packages, check:tla, test, lint, typecheck in that order, stopping at the first failure
pnpm changeset      # add a changeset (needed for changes to a published package; @nestrix-js/nestjs, @nestrix-js/ui and @nestrix-js/mcp share one version)
pnpm changeset status --since=origin/main  # what the PR check runs; exits non-zero if a published package changed without a changeset
pnpm version-packages # changeset version, then scripts/sync-agents-version.mjs updates the version in AGENTS.md: CI runs it for the version PR; do not run it locally and commit the result
pnpm release        # refuses to run outside .github/workflows/release.yml on main; never publish from a laptop (RELEASING.md)
```

Releases are Changesets plus npm trusted publishing and are switched off until the owner sets the `NPM_PUBLISH_ENABLED` repository variable. Agents never publish, set that variable or run `changeset publish`; `RELEASING.md` has the owner's steps.

CI runs locally with [`act`](https://nektosact.com) and Docker, without spending GitHub Actions minutes (the repository is private, 2,000 minutes a month). On colima, `--container-daemon-socket -` is required:

```bash
act push -W .github/workflows/ci.yml -P ubuntu-latest=catthehacker/ubuntu:act-latest --container-daemon-socket - -s GITHUB_TOKEN="$(gh auth token)"
act workflow_dispatch -W .github/workflows/nightly.yml -P ubuntu-latest=catthehacker/ubuntu:act-latest --container-daemon-socket - -s GITHUB_TOKEN="$(gh auth token)"
```

The `jaeger` job runs `docker compose` inside the job container, which needs the socket path inside the colima VM instead: `act push -W .github/workflows/ci.yml -j jaeger -P ubuntu-latest=catthehacker/ubuntu:act-latest --container-daemon-socket unix:///var/run/docker.sock`. Locally, `pnpm build && pnpm --filter jaeger-example check` runs the same check without `act`.

TypeScript config: every package has its own `tsconfig.json` that extends `tsconfig.base.json`, sets `composite`, `rootDir` and `outDir`, and is added to `references` in the root `tsconfig.json`. `verbatimModuleSyntax` is on: import types with `import type`, but import classes used as Nest constructor parameters as values (an `import type` there makes `design:paramtypes` silently `Function`). Biome's `useImportType` rule is off for this reason: its autofix makes exactly that change.

## Layout

```
packages/nestjs/      @nestrix-js/nestjs
packages/ui/          @nestrix-js/ui
packages/mcp/         @nestrix-js/mcp, stdio MCP server over the query API (phase 8)
packages/testing/     @nestrix-js/testing, private test harness (bootApp, in-memory spans)
packages/protocol/    private query-API types
apps/server/          phase 5
examples/             fixture apps, one per adapter and module format
spikes/               throwaway spike code, never published
benchmarks/
docs/
```
