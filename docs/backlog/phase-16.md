# Phase 16: the simpler dashboard (option F)

The owner chose option F from six mockups on 2026-12-23: today's black and white look with a sidebar, an Overview that starts with what to fix, a plain request list, and the waterfall first on a request. Why: a first-time user found the dashboard overwhelming (Overview: about 13 boxed cards; Requests: the list under 4 tiles, a chart and 13 filter controls; Trace: the waterfall below the fold).

## Rules for every task

- Every feature that exists today stays reachable. A card may move, fold away or be replaced by a sentence; a filter may sit behind "More filters". What the owner agreed to remove from the Overview: the health score, the two donuts, both Apdex displays, the KPI tiles, and the runtime card (Runtime is in the sidebar).
- Plain words in headings and problem sentences: "slowest 5%" (p95), "typical" (p50), "failed" (5xx or thrown). The exact term goes in a `title` tooltip.
- New API fields are optional. A page must work, without the time bars, against a backend that does not send them.
- No new dependency. Existing theme tokens only. Light and dark. No sideways page scroll at 390 px. Everything works by keyboard. Colour is never the only sign.

## Tasks

| ID | Task | Status |
|---|---|---|
| P16-01 | Shared contract: protocol fields, the kit's `TimeStrip` and `TimeLegend` | done |
| P16-02 | Both backends fill the new fields | done |
| P16-03 | Sidebar in the app shell | done |
| P16-04 | Overview: what to fix, two charts, routes with time bars, healthy state | done |
| P16-05 | Requests: search and list first, everything else behind "More filters" | done |
| P16-06 | One request: what is wrong, then the waterfall, then the rest | done |

## P16-01 / P16-02: the data

- `TraceSummary.timeByKind`: own time per kind of the trace's stored spans.
- `OverviewResponse.routeTimes`: own time per kind per route over the window's sampled traces, at most 50 routes, most time first.
- `QueryStatement.repeatedIn`: the trace that ran the statement the most times (3 or more), with its route.

Own time and kinds follow the Overview's existing rule on both backends: a span's duration minus its direct children's durations, never below 0, and `timeKeyOf`.

## P16-04: what goes in the fix list

Built in the UI (`views/overview/fix-list.ts`, pure and tested) from answers the API already has. One entry per route and topic, in this order:

1. **Failing**: an error group seen in the window with 3 or more events that is not quiet, resolved or ignored. "GET /archive fails every time" when 99% or more of the route's requests failed, "fails 12% of the time" otherwise. The reason is the error in plain words when the code is a known one (`lib/explain-error.ts`), otherwise the original message.
2. **Got worse**: the API's `attention` insights that are not already covered by 1.
3. **Repeats a query**: a statement with `repeatedIn`.
4. **Slow**: a route whose typical request (p50) is over the Apdex target (300 ms), with at least 5 requests.

The heading counts them ("One route is failing. Two could be faster."). With none: "Nothing needs fixing", and no list.

## As built

- When errors, queries or routes could not be read, the page says so and never says "Nothing needs fixing". The heading waits for every check before it gives a verdict.
- Without the error list the API's own error insights are used.
- A route whose requests succeed while something inside fails (a job, a handled error) is listed as "works, but something inside it fails", not as failing.
- The errors and queries behind the list are read every 10 seconds, the number beside Errors every 30: both come from stored traces, which cost more than the counters.
- The profiler's instance table lost two columns to the menu's width: the version is under the service, "last seen" under the instance.
- `routeTimes` counts every span of the traces whose root matches the service and environment filter, as the request list does; the overview's own `timeByKind` counts the filtered spans. On the server a list page splits at most 100,000 stored spans (rows past that have no `timeByKind`), and a failed split query leaves the field out.
