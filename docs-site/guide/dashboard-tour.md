# Dashboard tour

This page walks through every page of the dashboard and says what question it answers and where its numbers come from.

The order follows the menu on the left, which folds to icons. Overview, Requests, Errors and Logs come first, then the Performance, System and Manage groups. Every page has a header with the title, one line on what the page answers and the page's controls. Most headers also say whether the numbers are **counted before sampling** or **from sampled traces** (explained in [Sampling notes](./dashboard#sampling-notes)). Worse is red or amber, better is green, and arrows and words say it too. The pages work in dark and light themes and at phone width. Where there is no data for a number, the page shows a dash instead of inventing one. The [Dashboard](./dashboard) page has the details and the options.

## Overview

*What should I fix first?* A list in plain words, most urgent first: routes that fail, errors that keep happening, what got slower or fails more than in the window before, a query repeated in one request, slow routes. Each has a button to the place to look. With none, the title says "Nothing needs fixing". Below it, requests and failures over time, response time (typical, and the slowest 5%) with release markers, and the slowest routes with where their time goes. On the standalone server, also the SLO error budgets. **Counted before sampling**; errors, repeated queries and where the time goes come from sampled traces.

![The Overview: a failing route, a repeated query and a slow route, then where the time goes](../../docs/images/overview-light.webp)

## Requests

*Which requests just happened, and which were slow or failed?* The list itself: the result in words, where the time went as a coloured bar, and how long it took. Search and **Failed only** are above it; **More filters** opens the rest (status, route, method, type, release, user, attribute, duration; filter sets can be saved by name in your browser) and a timeline you can drag across to narrow the time range. **From sampled traces.**

![The Requests page: each request with its result, where its time went and how long it took](../../docs/images/requests-light.webp)

## Trace

*What happened in this one request?* What is wrong comes first, when something is: the span that failed first, or a query that ran several times. Then the span waterfall coloured by category, time by span kind and by class with a critical-path toggle, repeated queries, and the log lines written during it. When the trace was capped, a banner says how many spans were left out; see [Large traces](./large-traces). **From sampled traces.**

![A failed request: the banner names the query that failed, and the waterfall shows it in solid red](../../docs/images/trace-failed-light.webp)

## Errors

*What is failing, and is it new?* Errors grouped by type, message and route, with a state (New, Ongoing, Quiet, or Regressed when it comes back), charts of events over time, by exception type, by route, by weekday and hour, and per release. **Every event** switches to a flat list. On the standalone server you can also resolve, ignore or reopen a group. **From sampled traces.**

![The Errors page: error events over time, by type and by route](../../docs/images/errors-light.webp)

## Logs

*What did the app write?* Search over the stored log lines, newest first, by text, level and time range, with a link to each line's trace. Standalone server only. **From stored log lines.** See [Logs and metrics](./logs-and-metrics).

![The Logs page of the standalone server, with a link from each line to its trace](../../docs/images/logs-light.webp)

## Routes

*How does each route perform, and how did it change?* Tiles for routes, requests per minute, error rate and worst p95; the slowest routes by p95; a table with p50, p95, p99, errors, a requests trend and the change against the previous window; the latency histogram of the selected route; a **Compare** tab for window against window or release against release. Requests, errors and percentiles are **counted before sampling**; the release comparison and the histogram's links into the list use stored traces.

![The Routes page: traffic, error rate and the slowest routes](../../docs/images/routes-light.webp)

## Route detail

*Why did this route change?* Opened from a route. A "What changed" summary with ranked findings (a new or N+1 statement, a slower dependency or method, a new error, what got faster), time per request by kind, and tables for statements, methods, dependencies and errors. The KPI tiles and the histogram are **counted before sampling**; the findings and tables are **from sampled traces**, up to 2,000 per side, or a sample of about 200 per side on the standalone server. See [Route detail](./route-detail).

## Queries

*Which database statements are slow, frequent or run in a loop?* The slowest and most frequent statements as bar charts, and a table with total and mean time, calls per trace and an N+1 badge for statements that ran three or more times in a row in one trace, with example traces. Statement text never contains bind values. **From sampled traces.**

![The Queries page: the slowest and the most frequent statements](../../docs/images/queries-light.webp)

## Classes

*Which of my classes cost the most?* Calls, errors, average, total and own time per class, expandable to methods, with a donut of own time by kind (controller, service, repository, processor, guards and pipes, other). Calls, errors and total time are **counted before sampling**; own time is **from sampled traces**. Needs [method spans](./levels#level-2-method-spans).

## Profiler

*Where is the CPU going?* An on-demand CPU profile: a flame graph coloured by origin (your code, `node_modules`, Node built-ins, V8) with a legend, the top functions by self time and CPU by origin. On the standalone server the same tab profiles any instance that opted in. See [Profiler](./dashboard#profiler) and [remote CPU profiling](./standalone-server#remote-cpu-profiling). Not a counted or sampled-trace number: a recording of the process.

## Dependencies

*Which database, cache or host is slow or failing?* A health card for each dependency (kind, status, p95, error rate, calls, trend), calls over time, and a table with a link to its slowest call's trace. **From sampled traces.**

## Map

*What does the app talk to, and is it healthy?* The app in the centre and what it called, each node marked healthy, degraded, failing or no calls from the error rate and p95 of the calls into it, edge width following call volume, a node list and a side panel with the node's numbers and links. **From sampled traces.**

![The Map: the app, its database and the service it calls, each with its health](../../docs/images/map-light.webp)

## Runtime

*Is the process under pressure?* Event loop delay (p50, p99, max), heap, RSS and CPU over the last hour, with gauges and a word (Normal, Elevated, High) from fixed thresholds. Sampled every 10 seconds from the process; not spans, and **not available on the standalone server**, which does not see your processes (it has Metrics instead).

![The Runtime page: event loop delay, heap, memory and CPU of the process](../../docs/images/runtime-light.webp)

## Metrics

*How did CPU, memory and the event loop behave over time?* Standalone server only, when it runs with `NESTRIX_METRICS=on` or `all`. Charts of CPU, memory, heap, event-loop delay and request duration per service, environment and instance. With `all`, the application's own metrics follow (searchable by name, each split by one of its attributes on demand). Click a chart or drag across it to open the requests from those minutes. A trace's "Metrics around this time" link shows the same window from the other side.

## SLOs, Alerts and Settings

Standalone server only. **SLOs**: a budget ring for each objective, attainment, and the 1 h and 6 h burn rates against a 1x marker; computed from stored history. **Alerts**: each rule with its service and route, metric, threshold, window, pending duration, minimum requests and state (firing, pending, resolved, no data, disabled), forms to create, edit and delete rules (a burn-rate rule picks an SLO), a button that sends a signed test notification, and a delivery history with status, HTTP status and error category. A new rule's signing secret is shown once; the list shows only the webhook's origin. No data means too few requests in the window, and it leaves a firing alert firing. Values are counted from stored spans, so they reflect the services' sampling. **Settings**: read-only [API tokens](./mcp) with a copy-once display of a new token (only a hash is stored). The server's login page uses the same look and is still a plain form with no script.

![The SLOs page: objectives with the error budget left and how fast it burns](../../docs/images/slos-light.webp)
